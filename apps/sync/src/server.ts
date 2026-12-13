import type { Duplex } from 'node:stream'

import { Forbidden, type CloseEvent } from '@hocuspocus/common'
import { Server, type Connection, type Document, type Extension } from '@hocuspocus/server'
import { TiptapTransformer } from '@hocuspocus/transformer'
import { COLLAB_FIELD, createEditorExtensions, createEmptyDoc } from '@collab/editor-schema'
import type { JWTVerifyGetKey } from 'jose'
import * as Y from 'yjs'

import { clientAddress, documentIdInPath, isAllowedOrigin } from './auth/request.js'
import { canWriteContent, TicketError, verifyTicket } from './auth/ticket.js'
import type { Config } from './config.js'
import { notifyCommentsChanged, type CommentEvents } from './comments.js'
import { CLOSE_TOO_MANY_MESSAGES, dropConnections, dropExpiredConnections } from './connections.js'
import type { ConnectionContext } from './context.js'
import type { DocumentStore } from './db/document-store.js'
import type { Queryable } from './db/version-store.js'
import { isDocumentId } from './document-id.js'
import type { FanoutState } from './fanout.js'
import { handleHttp, type HealthState } from './health.js'
import { RateLimiter, TokenBucket } from './limits.js'
import type { Logger } from './logger.js'
import type { PermissionEvents } from './permissions.js'
import {
  applyPresencePolicy,
  MAX_PRESENCE_CLIENTS_PER_CONNECTION,
  pickColor,
  presenceId,
  presenceName,
  selfMessage,
} from './presence.js'
import { ConnectionRejected } from './rejections.js'
import { UnsavedDocuments } from './unsaved.js'
import { createVersionService, REQUEST_BURST, REQUEST_REFILL_PER_SECOND } from './versions.js'

export type { ConnectionContext } from './context.js'

export type ShutdownOutcome = 'closed' | 'timeout'

/** The client may try again shortly: we could not check its ticket right now. */
const UNAVAILABLE: CloseEvent = { code: 4503, reason: 'Unavailable' }

export interface SyncAppOptions {
  config: Config
  logger: Logger
  store: DocumentStore
  /** Where version history is read and written. In production: the same pool the store uses. */
  versionDb: Queryable
  /** Rejects if the database is unreachable or not migrated. Drives /readyz. */
  checkDatabase: () => Promise<void>
  /** The public keys that verify tickets. In production: fetched from Django and cached. */
  ticketKeys: JWTVerifyGetKey
  /** Where "someone's access changed" messages come from. In production: Redis. */
  permissionEvents: PermissionEvents
  /** Where "the comments on a document changed" messages come from. In production: Redis. */
  commentEvents: CommentEvents
  /**
   * Keeps a document in step across nodes (ADR 0015). Absent for a single node, where there is nothing
   * to keep in step with.
   */
  fanout?: { extension: Extension; state: FanoutState }
  /** Overridable so tests can control time. */
  clock?: () => number
  /** How often connections past their deadline are closed. */
  sweepIntervalMs?: number
}

export interface SyncApp {
  /** The underlying Hocuspocus server (exposed for tests and later phases). */
  server: Server<ConnectionContext>
  /** Start listening. Resolves with the actual port (useful when configured with an ephemeral one). */
  start(): Promise<number>
  /** Fail readiness so load balancers stop routing here, without closing anything yet. */
  drain(): void
  /** Drain, close connections, flush pending saves, and stop. Bounded by the configured timeout. */
  shutdown(reason?: string): Promise<ShutdownOutcome>
}

/**
 * Hocuspocus treats an EMPTY rejection from a hook as "I already answered, stop the hook chain".
 * A rejection carrying a value is re-thrown inside Node's HTTP handler, which can crash the
 * process. Keep this quirk in one place.
 */
function stopHookChain(): Promise<never> {
  // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
  return Promise.reject()
}

/** Client-controlled strings must be bounded before they reach a log line. */
function clip(value: string, max = 80): string {
  return value.length > max ? `${value.slice(0, max)}…` : value
}

/**
 * The colour a new connection shows in this document. The same person in a second tab keeps the
 * colour they already have; otherwise they get their usual colour unless a collaborator is using it.
 */
function assignPresenceColor(document: Document, connection: Connection, context: ConnectionContext): string {
  const taken = new Set<string>()
  let inherited: string | undefined
  for (const other of document.getConnections()) {
    const otherContext = other === connection ? undefined : (other.context as ConnectionContext | undefined)
    const color = otherContext?.presence.color
    if (color === undefined) continue
    if (otherContext?.user.id === context.user.id) inherited = color
    else taken.add(color)
  }
  return inherited ?? pickColor(context.user.id, taken)
}

/** Answer a WebSocket handshake with a plain HTTP error and hang up. Nothing is upgraded. */
function refuseUpgrade(
  socket: Duplex,
  status: number,
  reason: string,
  headers: Record<string, string> = {},
): void {
  const extra = Object.entries(headers)
    .map(([name, value]) => `${name}: ${value}\r\n`)
    .join('')
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n${extra}\r\n`)
}

export function createSyncApp({
  config,
  logger,
  store,
  versionDb,
  checkDatabase,
  ticketKeys,
  permissionEvents,
  commentEvents,
  fanout,
  clock = Date.now,
  sweepIntervalMs = 5_000,
}: SyncAppOptions): SyncApp {
  const health: HealthState = { draining: false }
  /** WebSockets open right now, including ones still authenticating. Drives SYNC_MAX_CONNECTIONS. */
  let openSockets = 0
  const allowedOrigins = new Set(config.allowedOrigins)
  const upgradeLimiter = new RateLimiter(config.upgradeLimitPerMinute, 60_000, clock)
  const versionService = createVersionService({
    db: versionDb,
    logger,
    namedMax: config.versions.namedMax,
    stateFormat: config.stateFormat,
    clock,
  })
  let timers: NodeJS.Timeout[] = []

  const checkDatabaseLogged = async (): Promise<void> => {
    try {
      await checkDatabase()
    } catch (err) {
      logger.error({ err }, 'readiness: database check failed')
      throw err
    }
  }

  /** A little randomness so a thousand connections made together do not all expire together. */
  const newDeadline = (): number => clock() + config.maxConnectionAgeMs * (0.9 + Math.random() * 0.2)

  // Documents whose last save failed. They are retried automatically and are never unloaded while
  // they hold changes that exist nowhere else (see src/unsaved.ts for the gap this closes).
  const unsaved: UnsavedDocuments = new UnsavedDocuments({
    baseMs: config.saveRetry.baseMs,
    maxMs: config.saveRetry.maxMs,
    logger,
    save: async (documentName, document) => {
      await store.save(documentName, Y.encodeStateAsUpdate(document))
    },
    // A retry that finally worked bypassed Hocuspocus' own save-then-unload path, so release the
    // document ourselves if nobody is connected (it re-checks that nothing is pending).
    recovered: async (_documentName, document): Promise<void> => {
      await server.hocuspocus.unloadDocument(document)
    },
  })

  const server: Server<ConnectionContext> = new Server<ConnectionContext>({
    name: config.name,
    port: config.port,
    ...(config.host === undefined ? {} : { address: config.host }),
    quiet: true, // we log through pino instead of Hocuspocus' start screen
    stopOnSignals: false, // index.ts owns signal handling so shutdown is logged and time-bounded
    debounce: config.storeDebounceMs,
    maxDebounce: config.storeMaxDebounceMs,
    websocketOptions: { maxPayload: config.maxPayloadBytes },
    extensions: fanout === undefined ? [] : [fanout.extension],

    async onRequest({ request, response }) {
      await handleHttp(request, response, {
        state: health,
        checkDatabase: checkDatabaseLogged,
        status: (documentId) => ({
          node: config.name,
          draining: health.draining,
          documents: server.hocuspocus.getDocumentsCount(),
          connections: server.hocuspocus.getConnectionsCount(),
          openSockets,
          limits: { connections: config.maxConnections, documents: config.maxDocuments },
          fanout: fanout === undefined ? 'off' : fanout.state.link,
          ...(documentId === undefined ? {} : { loaded: server.hocuspocus.documents.has(documentId) }),
        }),
      })
      return stopHookChain()
    },

    /**
     * Runs BEFORE the WebSocket is established, on the raw HTTP upgrade request. The cheapest place
     * to turn people away: no socket, no parsing, no auth work.
     */
    onUpgrade({ request, socket }) {
      const address = clientAddress(request, config.trustedProxyCount)

      // A node that is shutting down takes nobody new. Its readiness check already says so, but the router
      // has no health checks of its own, so the refusal has to come from here; the router then tries the
      // next node for this one connection (proxy_next_upstream http_503), and the person lands on it at once.
      if (health.draining) {
        refuseUpgrade(socket as Duplex, 503, 'Service Unavailable', { 'Retry-After': '1' })
        return stopHookChain()
      }

      // Load shedding comes first, before any per-person work: a node at its limit has no spare effort.
      if (openSockets >= config.maxConnections) {
        logger.warn({ openSockets }, 'upgrade refused: this node has its maximum number of connections')
        refuseUpgrade(socket as Duplex, 503, 'Service Unavailable', { 'Retry-After': '5' })
        return stopHookChain()
      }

      const hit = upgradeLimiter.hit(address)
      if (!hit.allowed) {
        logger.warn({ address }, 'upgrade refused: too many connection attempts')
        refuseUpgrade(socket as Duplex, 429, 'Too Many Requests', {
          'Retry-After': String(hit.retryAfterSeconds),
        })
        return stopHookChain()
      }

      if (!isAllowedOrigin(request.headers.origin, allowedOrigins)) {
        logger.warn(
          { address, origin: clip(String(request.headers.origin ?? '(none)')) },
          'upgrade refused: origin not allowed',
        )
        refuseUpgrade(socket as Duplex, 403, 'Forbidden')
        return stopHookChain()
      }
      logger.debug({ address }, 'upgrade accepted')
      // Count it until it closes, however far it got: a socket that never finishes authenticating still
      // costs a file descriptor and some memory, so it counts toward the limit too.
      openSockets += 1
      ;(socket as Duplex).once('close', () => {
        openSockets -= 1
      })
      return Promise.resolve()
    },

    async onAuthenticate({ documentName, token, connectionConfig, request }) {
      logger.debug({ documentName: clip(documentName), hasToken: token !== '' }, 'authenticating connection')
      // The name becomes a database key, so it must be a canonical UUID.
      if (!isDocumentId(documentName)) {
        logger.warn({ documentName: clip(documentName) }, 'connection rejected: invalid document id')
        throw new ConnectionRejected(Forbidden)
      }

      // Behind the router the URL path is "/<id>" and decides WHICH NODE this connection reaches. It must
      // name the document being opened, or a socket routed to one document's node could be used to open
      // another document there. (When routing is not required, a path that says nothing is fine.)
      const path = documentIdInPath(request.url)
      const pathRefused =
        path.kind === 'invalid' ||
        (path.kind === 'none' ? config.requireDocumentPath : path.id !== documentName)
      if (pathRefused) {
        logger.warn(
          { documentName, path: path.kind === 'document' ? clip(path.id) : path.kind },
          'connection rejected: the URL path does not name the document',
        )
        throw new ConnectionRejected(Forbidden)
      }

      let ticket
      try {
        ticket = await verifyTicket(token, {
          keys: ticketKeys,
          issuer: config.ticket.issuer,
          audience: config.ticket.audience,
          documentId: documentName,
        })
      } catch (error) {
        if (error instanceof TicketError && error.kind === 'unavailable') {
          logger.error({ err: error.cause, documentName }, 'connection rejected: cannot reach the ticket keys')
          throw new ConnectionRejected(UNAVAILABLE)
        }
        // Why it was invalid goes to the log (never the ticket itself); the client only learns "no".
        logger.warn(
          { documentName, reason: error instanceof TicketError ? String(error.cause) : 'unexpected' },
          'connection rejected: ticket not accepted',
        )
        throw new ConnectionRejected(Forbidden)
      }

      // The role in the (signed) ticket is the ONLY thing that decides write access. Hocuspocus
      // then drops every update from a read-only connection and answers "not applied".
      connectionConfig.readOnly = !canWriteContent(ticket.role)

      // Load shedding: this node already holds as many documents as it was told to. Opening ANOTHER one is
      // refused ("unavailable": the browser waits and tries again); joining one that is already open here
      // never is, so people already working are not turned away by a busy node.
      if (!server.hocuspocus.documents.has(documentName) && server.hocuspocus.getDocumentsCount() >= config.maxDocuments) {
        logger.warn({ documentName, documents: server.hocuspocus.getDocumentsCount() }, 'connection refused: this node holds its maximum number of documents')
        throw new ConnectionRejected(UNAVAILABLE)
      }

      // Without its link to the other nodes, this node cannot tell whether a document it does not hold is open
      // on another one right now. Say "unavailable, try again" at once rather than load it and hope: how the
      // Redis client behaves when Redis cannot be reached varies (it fails quickly when the connection is
      // reset, and left a connection hanging for 30+ seconds when Redis' address stopped answering), and a
      // refusal should not depend on that. A document already open HERE keeps taking people (ADR 0015).
      if (fanout?.state.link === 'down' && !server.hocuspocus.documents.has(documentName)) {
        logger.warn({ documentName }, 'connection refused: this node has lost its Redis link and does not hold the document')
        throw new ConnectionRejected(UNAVAILABLE)
      }
      logger.debug(
        { documentName, userId: ticket.userId, role: ticket.role, readOnly: connectionConfig.readOnly },
        'connection authenticated',
      )

      const pid = presenceId(ticket.userId, documentName)
      const context: ConnectionContext = {
        user: { id: ticket.userId, name: ticket.name },
        role: ticket.role,
        ticketId: ticket.id,
        deadlineAt: newDeadline(),
        flood: {
          bucket: new TokenBucket(config.messageBurst, config.messageRatePerSecond, clock),
          // The burst is one maximum-size message, so a big first sync always fits.
          bytes: new TokenBucket(config.maxPayloadBytes, config.messageBytesPerSecond, clock),
          tripped: false,
        },
        presence: { id: pid, name: presenceName(ticket.userId, ticket.name, pid), color: undefined, warned: false },
        versions: { bucket: new TokenBucket(REQUEST_BURST, REQUEST_REFILL_PER_SECOND, clock) },
      }
      return context
    },

    /**
     * Once a connection is established, tell it how it appears to others. A client never sees the
     * server-rewritten version of its OWN presence (the sender ignores an echo of its own state), so
     * without this it could not know the colour the server gave it, or recognise itself in the list.
     */
    connected({ connection, context }) {
      const presence = context.presence
      presence.color ??= assignPresenceColor(connection.document, connection, context)
      connection.sendStateless(selfMessage({ id: presence.id, name: presence.name, color: presence.color }))
      return Promise.resolve()
    },

    /**
     * Presence (cursors, "who is here") is published by the CLIENT and relayed to everyone, so
     * every update is rewritten here first: the name, colour and id are the server's, only a valid
     * cursor survives, and a connection can only touch the presence it owns. See presence.ts.
     */
    beforeHandleAwareness({ document, connection, context, states, removedClients }) {
      if (connection === undefined || context === undefined) return Promise.resolve() // server-internal update

      context.presence.color ??= assignPresenceColor(document, connection, context)

      const refused = applyPresencePolicy({
        states,
        removedClients,
        identity: { id: context.presence.id, name: context.presence.name, color: context.presence.color },
        owned: document.getClients(connection),
        // Only asked for a client id this connection has not used before, so the common case (a cursor
        // moving) never scans the other connections.
        ownedByOther: (clientId) =>
          document.getConnections().some((other) => other !== connection && document.getClients(other).has(clientId)),
        maxClients: MAX_PRESENCE_CLIENTS_PER_CONNECTION,
      })
      // A connection that is already closing still delivers its last "I am leaving" message after the
      // server released its clients. Dropping that is harmless and is not abuse, so it is not logged.
      if (refused > 0 && document.hasConnection(connection) && !context.presence.warned) {
        context.presence.warned = true // once per connection: a hostile client could otherwise fill the log
        logger.warn(
          { documentName: clip(document.name), userId: context.user.id, refused },
          'presence update partly refused: it named clients this connection does not own',
        )
      }
      return Promise.resolve()
    },

    /**
     * Version history requests (list, preview, save, restore, delete). The service answers on the same
     * connection and NEVER throws: Hocuspocus does not await this hook, so a throw here would be an
     * unhandled rejection, which exits the process. Messages that are not version requests (other
     * features share this channel) are ignored by the service.
     */
    onStateless({ connection, document, documentName, payload }) {
      return versionService.handle({ connection, document, documentName, payload })
    },

    // Per message. If a connection sends faster than a person (or an honest client) ever would, in
    // messages OR in bytes, hang up. We close the socket instead of throwing: a throw makes Hocuspocus
    // print a stack trace per violation, which would itself be a log-flooding tool.
    beforeHandleMessage({ context, connection, documentName, update }) {
      const withinMessageRate = context.flood.bucket.take()
      const withinByteRate = context.flood.bytes.take(update.byteLength)
      if ((!withinMessageRate || !withinByteRate) && !context.flood.tripped) {
        context.flood.tripped = true
        logger.warn(
          { documentName, userId: context.user.id, limit: withinMessageRate ? 'bytes' : 'messages', bytes: update.byteLength },
          'connection closed: message rate limit exceeded',
        )
        connection.webSocket.close(CLOSE_TOO_MANY_MESSAGES.code, CLOSE_TOO_MANY_MESSAGES.reason)
      }
      return Promise.resolve()
    },

    async onLoadDocument({ documentName }) {
      const stored = await store.load(documentName)
      if (stored) {
        logger.debug({ documentName }, 'document loaded from database')
        return stored
      }

      // A brand-new document is seeded here, ONCE, with its single empty paragraph. If
      // clients created it themselves, two clients opening a new document at the same
      // moment would each add a paragraph and the document would start with duplicates.
      logger.debug({ documentName }, 'new document: seeding with an empty paragraph')
      return TiptapTransformer.toYdoc(createEmptyDoc(), COLLAB_FIELD, createEditorExtensions())
    },

    async onStoreDocument({ documentName, document }) {
      try {
        await store.save(documentName, Y.encodeStateAsUpdate(document))
        unsaved.saved(documentName)
        logger.debug({ documentName }, 'document saved')
      } catch (err) {
        // Hocuspocus keeps the document in memory after this, but only until the next edit; if
        // everyone leaves first it unloads the document unsaved. So we also hold it ourselves and
        // retry by ourselves, and refuse to let it be unloaded until a save succeeds.
        unsaved.failed(documentName, document)
        logger.error({ err, documentName }, 'failed to save document; it is held in memory and retried')
        throw err
      }
    },

    // Vetoes unloading: a rejection from this hook cancels the unload. EMPTY, so Hocuspocus does
    // not print an error for it.
    beforeUnloadDocument({ documentName }): Promise<void> {
      return unsaved.has(documentName) ? stopHookChain() : Promise.resolve()
    },
  })

  return {
    server,

    async start() {
      await server.listen()
      const { port } = server.address
      logger.info({ port, name: config.name }, 'sync service listening')

      await permissionEvents.start((event) => {
        const closed = dropConnections(
          server.hocuspocus,
          event === 'all' ? 'all' : { documentId: event.documentId, userId: event.userId },
        )
        if (closed > 0) {
          logger.info(
            event === 'all' ? { closed } : { closed, documentName: event.documentId },
            'access changed: connections closed so clients re-authenticate',
          )
        }
      })

      // "The comments on a document changed": tell the connections that may read comments. (After a
      // Redis outage, `'all'` tells every open document, since a change may have been missed.)
      await commentEvents.start((event) => {
        const told = notifyCommentsChanged(server.hocuspocus, event, logger)
        if (told > 0) {
          logger.debug(
            event === 'all' ? { told } : { told, documentName: event.documentId },
            'comments changed: connections told to reload them',
          )
        }
      })

      timers = [
        setInterval(() => {
          const closed = dropExpiredConnections(server.hocuspocus, clock())
          if (closed > 0) logger.info({ closed }, 'connections reached their maximum age and were closed')
        }, sweepIntervalMs),
        setInterval(() => upgradeLimiter.sweep(), 60_000),
      ]
      for (const timer of timers) timer.unref()
      return port
    },

    drain() {
      health.draining = true
    },

    async shutdown(reason = 'shutdown') {
      this.drain()
      logger.info({ reason }, 'shutting down')
      for (const timer of timers) clearInterval(timer)
      await permissionEvents.stop()
      await commentEvents.stop()

      let timer: NodeJS.Timeout | undefined
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), config.shutdownTimeoutMs)
      })
      const closed = unsaved
        .flushAndRelease() // one last try for anything unsaved, then let the server unload it
        .then(() => server.destroy())
        .then(() => 'closed' as const)

      const outcome = await Promise.race([closed, timeout])
      clearTimeout(timer)

      if (outcome === 'timeout') {
        logger.error({ timeoutMs: config.shutdownTimeoutMs }, 'shutdown timed out; exiting anyway')
      } else {
        logger.info('shutdown complete')
      }
      return outcome
    },
  }
}
