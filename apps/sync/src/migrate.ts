import { ConfigError, loadConfig } from './config.js'
import { createPool } from './db/pool.js'
import { runMigrations } from './db/migrations.js'
import { createLogger } from './logger.js'

/** `node dist/migrate.js`: apply pending database migrations, then exit. */
try {
  const config = loadConfig()
  const logger = createLogger(config.logLevel, config.name)
  const pool = createPool(config, logger)
  try {
    const applied = await runMigrations(pool)
    logger.info({ applied }, applied.length > 0 ? 'migrations applied' : 'database is up to date')
  } finally {
    await pool.end()
  }
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(error.message)
  } else {
    console.error(error)
  }
  process.exit(1)
}
