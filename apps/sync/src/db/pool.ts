import { Pool } from 'pg'

import type { Config } from '../config.js'
import type { Logger } from '../logger.js'

export { Pool }

/**
 * One pool per process. Bounded size, and bounded waits: a stalled database must make
 * requests fail fast instead of piling up forever.
 */
export function createPool(
  config: Pick<Config, 'databaseUrl' | 'dbPoolMax'>,
  logger: Logger,
): Pool {
  const pool = new Pool({
    connectionString: config.databaseUrl,
    max: config.dbPoolMax,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 15_000,
  })

  // Without this listener, an error on an IDLE client (for example the database
  // restarting) is an unhandled 'error' event and crashes the whole process.
  pool.on('error', (err) => {
    logger.error({ err }, 'unexpected error on an idle database client')
  })

  return pool
}
