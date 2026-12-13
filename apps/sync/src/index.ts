import { createRemoteKeys } from './auth/ticket.js'
import { ConfigError, loadConfig, type Config } from './config.js'
import { checkDatabase, createDocumentStore } from './db/document-store.js'
import { createPool } from './db/pool.js'
import { createLogger } from './logger.js'
import { createRedisCommentEvents } from './comments.js'
import { createFanout } from './fanout.js'
import { createRedisPermissionEvents } from './permissions.js'
import { createSyncApp } from './server.js'

let config: Config
try {
  config = loadConfig()
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(error.message)
    process.exit(1)
  }
  throw error
}

const logger = createLogger(config.logLevel, config.name)
const pool = createPool(config, logger)
const app = createSyncApp({
  config,
  logger,
  store: createDocumentStore(
    pool,
    {
      autoIntervalMs: config.versions.autoIntervalMs,
      autoMax: config.versions.autoMax,
      logger,
    },
    { format: config.stateFormat },
  ),
  versionDb: pool,
  checkDatabase: () => checkDatabase(pool),
  ticketKeys: createRemoteKeys(config.ticket.jwksUrl),
  permissionEvents: createRedisPermissionEvents({
    url: config.redisUrl,
    channel: config.permissionChannel,
    logger,
  }),
  commentEvents: createRedisCommentEvents({
    url: config.redisUrl,
    channel: config.commentChannel,
    logger,
  }),
  ...(config.fanout
    ? { fanout: createFanout({ url: config.redisUrl, nodeId: config.name, prefix: config.fanoutPrefix, logger }) }
    : {}),
})

let stopping = false
async function stop(reason: string, exitCode = 0): Promise<void> {
  if (stopping) return
  stopping = true
  // Order matters: stop the server first (it flushes pending saves THROUGH the pool),
  // and only then close the pool.
  const outcome = await app.shutdown(reason)
  await pool.end().catch((err: unknown) => logger.error({ err }, 'error closing database pool'))
  process.exit(outcome === 'closed' ? exitCode : 1)
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void stop(signal))
}

// Unknown failure: try to flush documents, then exit non-zero so the orchestrator restarts us.
process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'uncaught exception')
  void stop('uncaughtException', 1)
})
process.on('unhandledRejection', (reason) => {
  logger.fatal({ err: reason }, 'unhandled rejection')
  void stop('unhandledRejection', 1)
})

// Not fatal if the database is down at boot: stay alive (liveness) but report not-ready until it
// recovers, instead of crash-looping.
await checkDatabase(pool).catch((err: unknown) =>
  logger.error({ err }, 'database is not reachable or not migrated yet; /readyz will report unavailable'),
)

await app.start()
