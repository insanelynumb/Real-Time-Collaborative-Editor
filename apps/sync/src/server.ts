import { Forbidden } from '@hocuspocus/common'
import { Server } from '@hocuspocus/server'
import { TiptapTransformer } from '@hocuspocus/transformer'
import { COLLAB_FIELD, createEditorExtensions, createEmptyDoc } from '@collab/editor-schema'
import * as Y from 'yjs'

import type { Config } from './config.js'
import type { DocumentStore } from './db/document-store.js'
import { isDocumentId } from './document-id.js'
import { handleHttp, type HealthState } from './health.js'
import type { Logger } from './logger.js'
import { ConnectionRejected } from './rejections.js'

export type ShutdownOutcome = 'closed' | 'timeout'

/** Data attached to every authenticated connection (`context` in later hooks). */
export interface ConnectionContext {
  user: { id: string; name: string }
}

export interface SyncAppOptions {
  config: Config
  logger: Logger
  store: DocumentStore
  /** Rejects if the database is unreachable or not migrated. Drives /readyz. */
  checkDatabase: () => Promise<void>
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
 * Hocuspocus treats an EMPTY rejection from `onRequest` as "I already answered,
 * stop the hook chain". A rejection carrying a value is re-thrown inside Node's
 * HTTP handler, which can crash the process. Keep this quirk in one place.
 */
function stopHookChain(): Promise<never> {
  // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
  return Promise.reject()
}

/** Client-controlled strings must be bounded before they reach a log line. */
function clip(value: string, max = 80): string {
  return value.length > max ? `${value.slice(0, max)}…` : value
}

export function createSyncApp({ config, logger, store, checkDatabase }: SyncAppOptions): SyncApp {
  const health: HealthState = { draining: false }

  const checkDatabaseLogged = async (): Promise<void> => {
    try {
      await checkDatabase()
    } catch (err) {
      logger.error({ err }, 'readiness: database check failed')
      throw err
    }
  }

  const server = new Server<ConnectionContext>({
    name: config.name,
    port: config.port,
    quiet: true, // we log through pino instead of Hocuspocus' start screen
    stopOnSignals: false, // index.ts owns signal handling so shutdown is logged and time-bounded
    debounce: config.storeDebounceMs,
    maxDebounce: config.storeMaxDebounceMs,
    websocketOptions: { maxPayload: config.maxPayloadBytes },

    async onRequest({ request, response }) {
      await handleHttp(request, response, { state: health, checkDatabase: checkDatabaseLogged })
      return stopHookChain()
    },

    onAuthenticate({ documentName }) {
      // Every mode: the name becomes a database key, so it must be a canonical UUID.
      if (!isDocumentId(documentName)) {
        logger.warn({ documentName: clip(documentName) }, 'connection rejected: invalid document id')
        return Promise.reject(new ConnectionRejected(Forbidden))
      }

      // Deny by default. Real ticket verification arrives in Phase 2.
      if (config.authMode === 'deny') {
        logger.warn({ documentName }, 'connection rejected: authentication is not implemented yet')
        return Promise.reject(new ConnectionRejected(Forbidden))
      }

      // dev-open: local development only (config refuses it when SYNC_ENV=production).
      return Promise.resolve({ user: { id: 'anonymous', name: 'Anonymous' } })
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
        logger.debug({ documentName }, 'document saved')
      } catch (err) {
        // Re-throw: Hocuspocus then keeps the document in memory and retries, so no
        // edits are lost. We only add a structured log line for it.
        logger.error({ err, documentName }, 'failed to save document; it stays in memory and will be retried')
        throw err
      }
    },
  })

  return {
    server,

    async start() {
      await server.listen()
      const { port } = server.address
      logger.info({ port, authMode: config.authMode, env: config.env }, 'sync service listening')
      if (config.authMode === 'dev-open') {
        logger.warn('AUTH MODE dev-open: ANYONE can read and write ANY document. Local development only.')
      }
      return port
    },

    drain() {
      health.draining = true
    },

    async shutdown(reason = 'shutdown') {
      this.drain()
      logger.info({ reason }, 'shutting down')

      let timer: NodeJS.Timeout | undefined
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), config.shutdownTimeoutMs)
      })
      const closed = server.destroy().then(() => 'closed' as const)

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
