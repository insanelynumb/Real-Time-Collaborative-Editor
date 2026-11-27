import { inject } from 'vitest'

import { loadConfig, type Config } from '../../src/config.js'
import { checkDatabase, createDocumentStore, type DocumentStore } from '../../src/db/document-store.js'
import { createPool, type Pool } from '../../src/db/pool.js'
import { createLogger } from '../../src/logger.js'
import { createSyncApp, type SyncApp } from '../../src/server.js'

/** A valid configuration for tests. Fast save timing, dev-open auth, silent logs, ephemeral port. */
export function testConfig(overrides: Record<string, string> = {}): Config {
  const config = loadConfig({
    DATABASE_URL: inject('databaseUrl'),
    SYNC_ENV: 'test',
    SYNC_AUTH_MODE: 'dev-open',
    SYNC_LOG_LEVEL: 'silent',
    SYNC_STORE_DEBOUNCE_MS: '50',
    SYNC_STORE_MAX_DEBOUNCE_MS: '200',
    SYNC_SHUTDOWN_TIMEOUT_MS: '5000',
    ...overrides,
  })
  // Port 0 asks the OS for a free port so parallel test files never collide.
  return { ...config, port: 0 }
}

export interface TestApp {
  app: SyncApp
  port: number
  pool: Pool
  /** The REAL store, even when the app was given a wrapped one. Use it to inspect what is persisted. */
  store: DocumentStore
  config: Config
  /** Gracefully stop the server (flushing pending saves) and close the pool. */
  stop(): Promise<void>
}

export interface TestAppOptions {
  /** Replace the readiness check, to simulate an unhealthy database. */
  checkDatabase?: () => Promise<void>
  /** Wrap the store the app uses, to inject failures. */
  wrapStore?: (real: DocumentStore) => DocumentStore
}

export async function startTestApp(
  overrides: Record<string, string> = {},
  options: TestAppOptions = {},
): Promise<TestApp> {
  const config = testConfig(overrides)
  const logger = createLogger(config.logLevel)
  const pool = createPool(config, logger)
  const store = createDocumentStore(pool)
  const app = createSyncApp({
    config,
    logger,
    store: options.wrapStore ? options.wrapStore(store) : store,
    checkDatabase: options.checkDatabase ?? (() => checkDatabase(pool)),
  })
  const port = await app.start()

  let stopping: Promise<void> | undefined

  return {
    app,
    port,
    pool,
    store,
    config,
    // Idempotent: tests may stop an app explicitly and the cleanup hook stops it again.
    stop() {
      stopping ??= (async () => {
        await app.shutdown('test cleanup')
        await pool.end()
      })()
      return stopping
    },
  }
}
