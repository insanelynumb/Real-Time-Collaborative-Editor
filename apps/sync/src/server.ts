import { Forbidden } from '@hocuspocus/common'
import { Server } from '@hocuspocus/server'

import type { Config } from './config.js'
import { handleHttp, type HealthState } from './health.js'
import type { Logger } from './logger.js'
import { ConnectionRejected } from './rejections.js'

export type ShutdownOutcome = 'closed' | 'timeout'

export interface SyncApp {
  /** The underlying Hocuspocus server (exposed for tests and later phases). */
  server: Server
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

export function createSyncApp(config: Config, logger: Logger): SyncApp {
  const health: HealthState = { draining: false }

  const server = new Server({
    name: config.name,
    port: config.port,
    quiet: true, // we log through pino instead of Hocuspocus' start screen
    stopOnSignals: false, // index.ts owns signal handling so shutdown is logged and time-bounded

    onRequest({ request, response }) {
      handleHttp(request, response, health)
      return stopHookChain()
    },

    // Deny by default. Real ticket verification arrives in Phase 2; until then no
    // client may open a document, so an accidentally exposed server cannot be abused.
    onAuthenticate({ documentName }) {
      logger.warn({ documentName }, 'connection rejected: authentication is not implemented yet')
      return Promise.reject(new ConnectionRejected(Forbidden))
    },
  })

  return {
    server,

    async start() {
      await server.listen()
      const { port } = server.address
      logger.info({ port }, 'sync service listening')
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
