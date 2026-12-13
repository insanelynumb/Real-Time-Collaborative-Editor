import type { Connection, Document, LocalTransactionOrigin, onStatelessPayload } from '@hocuspocus/server'
import { TiptapTransformer } from '@hocuspocus/transformer'
import { COLLAB_FIELD, createEditorExtensions } from '@collab/editor-schema'
import { getSchema, type JSONContent } from '@tiptap/core'
import type { Schema } from '@tiptap/pm/model'
import { prosemirrorJSONToYXmlFragment } from 'y-prosemirror'
import * as Y from 'yjs'
import { z } from 'zod'

import { canWriteContent } from './auth/ticket.js'
import type { ConnectionContext } from './context.js'
import {
  countVersions,
  deleteVersion,
  getVersion,
  historySummary,
  insertVersion,
  listVersions,
  pruneVersions,
  hashState,
  type Queryable,
  type VersionMeta,
} from './db/version-store.js'
import { encodeDocument, type StateFormat } from './db/state-codec.js'
import type { Logger } from './logger.js'

/**
 * VERSION HISTORY OVER THE EXISTING WEBSOCKET (ADR 0012).
 *
 * People ask the server for the history of the document they have open, save a named version,
 * preview an old one, restore it, or delete it. These are small request/response exchanges, carried
 * as Hocuspocus "stateless" messages on the connection that is already authenticated. That gives us,
 * for free: no new HTTP endpoint (so no new CORS/CSP/proxy rule), the role from the signed ticket,
 * and a connection that is already pinned to the node holding the live document.
 *
 * Three rules shape everything below.
 *
 *  1. NEVER THROW. Hocuspocus does not await a stateless handler, so an exception here becomes an
 *     unhandled rejection, which this service treats as fatal and exits on. One malformed message
 *     from one client must never be able to stop the server for everyone. `handle` catches
 *     everything and answers with an error instead.
 *  2. THE DOCUMENT COMES FROM THE CONNECTION, never from the message. A client can only ever reach
 *     the history of the document its ticket was issued for.
 *  3. THE ROLE COMES FROM THE TICKET. Editors and owners may use history; only owners may delete.
 */

/** A request is a few dozen bytes. Anything bigger is not ours, and is not even parsed. */
export const MAX_REQUEST_CHARS = 2_048
/** Above autoMax + namedMax (each at most 1000) + the safety versions, so the list is never cut. */
export const LIST_LIMIT = 2_500
/** A preview is sent whole in one message; refuse to build one bigger than this. */
export const MAX_PREVIEW_CHARS = 4 * 1024 * 1024
/** Versions made automatically before a restore are only a safety net, so only the newest are kept. */
export const MAX_BEFORE_RESTORE = 50
/** Pending version operations allowed per document before new ones are refused as "busy". */
export const MAX_QUEUE_DEPTH = 20
/** Tries at "keep the live state, with no edit slipping in meanwhile" before a restore gives up. */
export const SAFETY_ATTEMPTS = 3
/** Per connection: a short burst (opening the panel), then a steady trickle. */
export const REQUEST_BURST = 10
export const REQUEST_REFILL_PER_SECOND = 2
export const MAX_LABEL_CHARS = 100

const requestId = z.string().min(1).max(64)
const versionId = z.uuid()

const requestSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('versions.list'), id: requestId }),
  z.strictObject({ type: z.literal('versions.get'), id: requestId, versionId }),
  z.strictObject({ type: z.literal('versions.create'), id: requestId, label: z.string().max(1_000) }),
  z.strictObject({ type: z.literal('versions.restore'), id: requestId, versionId }),
  z.strictObject({ type: z.literal('versions.delete'), id: requestId, versionId }),
])
export type VersionRequest = z.infer<typeof requestSchema>

export type VersionErrorCode =
  | 'bad-request'
  | 'forbidden'
  | 'not-found'
  | 'too-many-requests'
  | 'limit-reached'
  | 'busy'
  | 'too-large'
  | 'corrupt'
  | 'unavailable'

/** What the person is told. Deliberately generic: details go to the log, not to the client. */
const MESSAGES: Record<VersionErrorCode, string> = {
  'bad-request': 'That request was not understood.',
  forbidden: 'You do not have permission to do that.',
  'not-found': 'That version no longer exists.',
  'too-many-requests': 'Too many requests. Wait a moment and try again.',
  'limit-reached': 'This document has reached its limit of named versions. Delete one first.',
  busy: 'The document is busy. Try again in a moment.',
  'too-large': 'That version is too large to preview.',
  corrupt: 'That version cannot be read.',
  unavailable: 'Version history is unavailable right now. Try again shortly.',
}

class VersionError extends Error {
  constructor(readonly code: VersionErrorCode) {
    super(MESSAGES[code])
  }
}

/** The shape of a version in a message: no account ids, only a display name. */
export interface WireVersion {
  id: string
  kind: VersionMeta['kind']
  label: string | null
  capturedAt: string
  author: string | null
  bytes: number
}

function toWire(meta: VersionMeta): WireVersion {
  return {
    id: meta.id,
    kind: meta.kind,
    label: meta.label,
    capturedAt: meta.capturedAt.toISOString(),
    author: meta.createdBy?.name ?? null,
    bytes: meta.bytes,
  }
}

let cachedSchema: Schema | undefined
function schema(): Schema {
  cachedSchema ??= getSchema(createEditorExtensions())
  return cachedSchema
}

/**
 * Saved bytes -> the document as ProseMirror JSON, checked against OUR schema. Whatever is in the
 * database, a version is only ever shown or restored if it is a valid document. The result is
 * ProseMirror's own canonical JSON, so unknown attributes are gone and every default is filled in.
 */
export function stateToContent(state: Uint8Array): JSONContent {
  const scratch = new Y.Doc()
  try {
    Y.applyUpdate(scratch, state)
    const raw = TiptapTransformer.fromYdoc(scratch, COLLAB_FIELD) as JSONContent
    const node = schema().nodeFromJSON(raw)
    node.check()
    return node.toJSON() as JSONContent
  } catch {
    throw new VersionError('corrupt')
  } finally {
    scratch.destroy()
  }
}

/**
 * A version name as people see it: one line, no control or direction-override characters (which can
 * make text appear to say something else), 1 to 100 characters. `null` if nothing usable is left.
 */
export function normalizeLabel(raw: string): string | null {
  const cleaned = raw
    .normalize('NFC')
    .replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069\u200B\u2060\uFEFF]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const length = [...cleaned].length
  return length >= 1 && length <= MAX_LABEL_CHARS ? cleaned : null
}

/**
 * Runs tasks for one key one after another, and refuses new ones once too many are waiting. Version
 * operations on a document must not interleave (two restores, or a restore and a delete), and a
 * client that floods them must be turned away instead of growing a queue without limit.
 */
export class KeyedQueue {
  private readonly lanes = new Map<string, { tail: Promise<void>; depth: number }>()

  constructor(private readonly maxDepth: number) {}

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const lane = this.lanes.get(key) ?? { tail: Promise.resolve(), depth: 0 }
    if (lane.depth >= this.maxDepth) return Promise.reject(new VersionError('busy'))
    lane.depth += 1
    this.lanes.set(key, lane)

    const result = lane.tail.then(task)
    lane.tail = result.then(
      () => undefined,
      () => undefined,
    )
    const finished = (): void => {
      lane.depth -= 1
      if (lane.depth === 0) this.lanes.delete(key)
    }
    result.then(finished, finished)
    return result
  }

  get size(): number {
    return this.lanes.size
  }
}

export interface VersionServiceOptions {
  db: Queryable
  logger: Logger
  /** Named versions allowed per document. */
  namedMax: number
  /** The format a live document is saved to history in (the same one the document store writes). Default 2. */
  stateFormat?: StateFormat
  /** Overridable so tests can control time. */
  clock?: () => number
}

export interface VersionService {
  /** Handle one stateless message. Always resolves; never throws. */
  handle(message: Pick<onStatelessPayload, 'connection' | 'document' | 'documentName' | 'payload'>): Promise<void>
}

export function createVersionService({ db, logger, namedMax, stateFormat = 2, clock = Date.now }: VersionServiceOptions): VersionService {
  const queue = new KeyedQueue(MAX_QUEUE_DEPTH)

  function send(connection: Connection, message: unknown): void {
    try {
      connection.sendStateless(JSON.stringify(message))
    } catch (error) {
      // The connection closed while we worked. There is no one left to tell.
      logger.debug({ err: error }, 'version reply not delivered')
    }
  }

  const refuse = (connection: Connection, id: string | null, code: VersionErrorCode): void =>
    send(connection, { type: 'versions.error', id, code, message: MESSAGES[code] })

  /**
   * Keep the document's live state in the history, then run `apply` in the SAME synchronous step as
   * the last check that nothing changed. Saving takes a database round trip, during which someone may
   * type; a "before restore" copy that misses their words would make the restore destroy them with no
   * way back. So we watch the document for updates while saving, and start over if there was one.
   */
  async function keepLiveStateThen(
    document: Document,
    connection: Connection,
    documentName: string,
    context: ConnectionContext,
    apply: () => void,
  ): Promise<VersionMeta | null> {
    for (let attempt = 0; attempt < SAFETY_ATTEMPTS; attempt += 1) {
      let changed = false
      const mark = (): void => {
        changed = true
      }
      document.on('update', mark)
      try {
        const live = encodeDocument(document, stateFormat)
        // If this exact state is already somewhere in the history, it is already safe.
        const history = await historySummary(db, documentName, hashState(live.bytes, live.format))
        const saved = history.alreadyInHistory
          ? null
          : await insertVersion(db, {
              documentId: documentName,
              kind: 'before-restore',
              state: live.bytes,
              format: live.format,
              capturedAt: new Date(clock()),
              createdBy: { id: context.user.id, name: context.presence.name },
            })

        if (!changed && document.hasConnection(connection)) {
          apply() // synchronous: nothing can be typed between the check above and this line
          return saved
        }
        if (saved) await deleteVersion(db, documentName, saved.id) // out of date: it missed an edit
        if (!document.hasConnection(connection)) throw new VersionError('unavailable')
      } finally {
        document.off('update', mark)
      }
    }
    throw new VersionError('busy')
  }

  const isHistoryUser = (context: ConnectionContext): boolean => canWriteContent(context.role)

  /**
   * Tell every editor and owner connected to this node that the history list changed.
   *
   * Sent connection by connection, NOT with `document.broadcastStateless(..., filter)`. When the same
   * document is open on two nodes the fan-out relays a broadcast to the other node, and a relayed
   * broadcast loses its filter: viewers there would be told. This notice has no content, but "somebody
   * saved a version" is still something only people who can see history should hear.
   * (An editor on the OTHER node therefore does not get the live refresh; their list reloads when
   * they reopen the panel. That only matters in the short window when one document is on two nodes.)
   */
  function announceChange(document: Document): void {
    for (const other of document.getConnections()) {
      const otherContext = other.context as ConnectionContext | undefined
      if (otherContext !== undefined && isHistoryUser(otherContext)) send(other, { type: 'versions.changed' })
    }
  }

  async function perform(
    request: VersionRequest,
    document: Document,
    connection: Connection,
    documentName: string,
    context: ConnectionContext,
  ): Promise<void> {
    const reply = (op: string, data: unknown): void =>
      send(connection, { type: 'versions.ok', id: request.id, op, data })

    switch (request.type) {
      case 'versions.list': {
        const versions = await listVersions(db, documentName, LIST_LIMIT)
        reply('list', { versions: versions.map(toWire) })
        return
      }

      case 'versions.get': {
        const found = await getVersion(db, documentName, request.versionId)
        if (!found) throw new VersionError('not-found')
        const message = JSON.stringify({
          type: 'versions.ok',
          id: request.id,
          op: 'get',
          data: { version: toWire(found.meta), content: stateToContent(found.state) },
        })
        if (message.length > MAX_PREVIEW_CHARS) throw new VersionError('too-large')
        connection.sendStateless(message)
        return
      }

      case 'versions.create': {
        const label = normalizeLabel(request.label)
        if (label === null) throw new VersionError('bad-request')
        if ((await countVersions(db, documentName, 'named')) >= namedMax) throw new VersionError('limit-reached')

        // The LIVE document, not the database row: the row can be several seconds behind.
        const live = encodeDocument(document, stateFormat)
        const created = await insertVersion(db, {
          documentId: documentName,
          kind: 'named',
          label,
          state: live.bytes,
          format: live.format,
          capturedAt: new Date(clock()),
          createdBy: { id: context.user.id, name: context.presence.name },
        })
        logger.info({ documentName, userId: context.user.id, versionId: created.id }, 'named version saved')
        reply('create', { version: toWire(created) })
        announceChange(document)
        return
      }

      case 'versions.restore': {
        const found = await getVersion(db, documentName, request.versionId)
        if (!found) throw new VersionError('not-found')
        // Prove the version is a valid document BEFORE touching anything.
        const content = stateToContent(found.state)

        const safety = await keepLiveStateThen(document, connection, documentName, context, () => {
          // A forward edit: the document is diffed against the old content and only what differs is
          // changed, as an ordinary update every client merges. It is NOT a replacement of the
          // document, so people who are editing keep their cursors and later edits still merge.
          document.transact(
            () => {
              prosemirrorJSONToYXmlFragment(schema(), content, document.getXmlFragment(COLLAB_FIELD))
            },
            { source: 'local' } satisfies LocalTransactionOrigin,
          )
        })
        await pruneVersions(db, documentName, 'before-restore', MAX_BEFORE_RESTORE)

        logger.info(
          { documentName, userId: context.user.id, versionId: found.meta.id, safetyVersionId: safety?.id ?? null },
          'version restored',
        )
        reply('restore', { restored: toWire(found.meta), safety: safety ? toWire(safety) : null })
        document.broadcastStateless(
          JSON.stringify({
            type: 'document.restored',
            by: context.presence.name,
            capturedAt: found.meta.capturedAt.toISOString(),
          }),
        )
        announceChange(document)
        return
      }

      case 'versions.delete': {
        if (context.role !== 'owner') throw new VersionError('forbidden')
        if (!(await deleteVersion(db, documentName, request.versionId))) throw new VersionError('not-found')
        logger.info({ documentName, userId: context.user.id, versionId: request.versionId }, 'version deleted')
        reply('delete', { id: request.versionId })
        announceChange(document)
        return
      }
    }
  }

  async function process({ connection, document, documentName, payload }: Parameters<VersionService['handle']>[0]): Promise<void> {
    const context = connection.context as ConnectionContext | undefined
    if (context === undefined) return

    // Anything that is not a version request is not ours (other features share this channel).
    if (payload.length > MAX_REQUEST_CHARS) {
      refuse(connection, null, 'bad-request')
      return
    }
    let raw: unknown
    try {
      raw = JSON.parse(payload)
    } catch {
      return
    }
    if (typeof raw !== 'object' || raw === null) return
    const type = (raw as { type?: unknown }).type
    if (typeof type !== 'string' || !type.startsWith('versions.')) return

    const claimedId = (raw as { id?: unknown }).id
    const id = typeof claimedId === 'string' && claimedId.length > 0 && claimedId.length <= 64 ? claimedId : null

    if (!context.versions.bucket.take()) {
      refuse(connection, id, 'too-many-requests')
      return
    }
    const parsed = requestSchema.safeParse(raw)
    if (!parsed.success) {
      refuse(connection, id, 'bad-request')
      return
    }
    const request = parsed.data

    if (!isHistoryUser(context)) {
      logger.warn({ documentName, userId: context.user.id, role: context.role }, 'version request refused: role')
      refuse(connection, request.id, 'forbidden')
      return
    }
    if (request.type === 'versions.delete' && context.role !== 'owner') {
      refuse(connection, request.id, 'forbidden')
      return
    }

    try {
      await queue.run(documentName, () => perform(request, document, connection, documentName, context))
    } catch (error) {
      if (error instanceof VersionError) {
        refuse(connection, request.id, error.code)
        return
      }
      // A database failure or a bug. The details are for the log; the person is told to try again.
      logger.error({ err: error, documentName, userId: context.user.id, op: request.type }, 'version request failed')
      refuse(connection, request.id, 'unavailable')
    }
  }

  return {
    async handle(message) {
      try {
        await process(message)
      } catch (error) {
        // Not reachable by design (everything above is caught), but this is the line that keeps a bug
        // from becoming a crash of the whole service. See rule 1 at the top of this file.
        logger.error({ err: error, documentName: message.documentName }, 'unexpected error in the version service')
      }
    },
  }
}
