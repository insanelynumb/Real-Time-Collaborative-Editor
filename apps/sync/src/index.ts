import { ConfigError, loadConfig, type Config } from './config.js'
import { createLogger } from './logger.js'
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
const app = createSyncApp(config, logger)

let stopping = false
async function stop(reason: string, exitCode = 0): Promise<void> {
  if (stopping) return
  stopping = true
  const outcome = await app.shutdown(reason)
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

await app.start()
