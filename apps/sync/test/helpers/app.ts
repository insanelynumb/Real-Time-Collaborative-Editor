import { inject } from 'vitest'

import { loadConfig, type Config } from '../../src/config.js'
import { checkDatabase, createDocumentStore, type DocumentStore } from '../../src/db/document-store.js'
import { createPool, type Pool } from '../../src/db/pool.js'
import type { Queryable } from '../../src/db/version-store.js'
import { createFanout } from '../../src/fanout.js'
import { createLogger } from '../../src/logger.js'
import { createSyncApp, type SyncApp } from '../../src/server.js'
import { createMemoryCommentEvents } from './comment-events.js'
import { createMemoryPermissionEvents } from './permission-events.js'
import { issuer, TEST_ORIGIN } from './tickets.js'
import type { CommentEvent } from '../../src/comments.js'
import type { PermissionEvent } from '../../src/permissions.js'
import type { JWTVerifyGetKey } from 'jose'

/**
 * A valid configuration for tests: fast save timing, silent logs, ephemeral port. The abuse
 * limits are set very high so ordinary tests never trip them; tests about limits lower them.
 */
export function testConfig(overrides: Record<string, string> = {}): Config {
  const config = loadConfig({
    DATABASE_URL: inject('databaseUrl'),
    // Set TEST_LOG_LEVEL=warn (or debug) to see why the server refused or closed a connection.
    // Bind to one explicit address. A wildcard bind can share an ephemeral port with another
    // process's 127.0.0.1 listener on macOS, so parallel test workers could reach each other.
    SYNC_HOST: '127.0.0.1',
    SYNC_LOG_LEVEL: process.env.TEST_LOG_LEVEL ?? 'silent',
    SYNC_STORE_DEBOUNCE_MS: '50',
    SYNC_STORE_MAX_DEBOUNCE_MS: '200',
    SYNC_SHUTDOWN_TIMEOUT_MS: '5000',
    // Never fetched or connected to: tests inject the keys and the permission events.
    SYNC_TICKET_JWKS_URL: 'http://127.0.0.1:9/.well-known/jwks.json',
    SYNC_REDIS_URL: 'redis://127.0.0.1:9',
    SYNC_ALLOWED_ORIGINS: TEST_ORIGIN,
    SYNC_UPGRADE_RATE_LIMIT_PER_MINUTE: '1000000',
    SYNC_MESSAGE_RATE_PER_SECOND: '1000000',
    SYNC_MESSAGE_BURST: '1000000',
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
  /** Announce a permission change, as Django would through Redis. */
  announce(event: PermissionEvent | 'all'): void
  /** Announce that a document's comments changed, as Django would through Redis. */
  announceComments(event: CommentEvent | 'all'): void
  /** Gracefully stop the server (flushing pending saves) and close the pool. */
  stop(): Promise<void>
}

export interface TestAppOptions {
  /** Replace the readiness check, to simulate an unhealthy database. */
  checkDatabase?: () => Promise<void>
  /** Wrap the store the app uses, to inject failures. */
  wrapStore?: (real: DocumentStore) => DocumentStore
  /** Replace where version history is read and written (to inject failures). Default: the real pool. */
  versionDb?: Queryable
  /** Trust a different key set than the shared test issuer (for example one that fails). */
  ticketKeys?: JWTVerifyGetKey
  /** Control time (maximum connection age). */
  clock?: () => number
  sweepIntervalMs?: number
  /**
   * Keep this node's documents in step with other nodes through the REAL Redis. Nodes that should
   * talk to each other share a `prefix`; give each test its own so parallel tests never overhear one
   * another (Redis channels are global to the server).
   */
  fanout?: { prefix: string; /** Another address for the node to reach Redis at (a proxy a test can cut). */ url?: string }
}

export async function startTestApp(
  overrides: Record<string, string> = {},
  options: TestAppOptions = {},
): Promise<TestApp> {
  const config = testConfig(overrides)
  const logger = createLogger(config.logLevel)
  const pool = createPool(config, logger)
  const store = createDocumentStore(
    pool,
    {
      autoIntervalMs: config.versions.autoIntervalMs,
      autoMax: config.versions.autoMax,
      logger,
    },
    { format: config.stateFormat },
  )
  const permissions = createMemoryPermissionEvents()
  const comments = createMemoryCommentEvents()
  const app = createSyncApp({
    config,
    logger,
    store: options.wrapStore ? options.wrapStore(store) : store,
    versionDb: options.versionDb ?? pool,
    checkDatabase: options.checkDatabase ?? (() => checkDatabase(pool)),
    ticketKeys: options.ticketKeys ?? issuer.keys,
    permissionEvents: permissions.events,
    commentEvents: comments.events,
    ...(options.fanout
      ? { fanout: createFanout({ url: options.fanout.url ?? inject('redisUrl'), nodeId: config.name, prefix: options.fanout.prefix, logger }) }
      : {}),
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.sweepIntervalMs ? { sweepIntervalMs: options.sweepIntervalMs } : {}),
  })
  const port = await app.start()

  let stopping: Promise<void> | undefined

  return {
    app,
    port,
    pool,
    store,
    config,
    announce: (event) => permissions.emit(event),
    announceComments: (event) => comments.emit(event),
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
