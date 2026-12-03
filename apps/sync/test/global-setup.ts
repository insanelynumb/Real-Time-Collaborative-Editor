import { existsSync } from 'node:fs'

import type { TestProject } from 'vitest/node'

import { createLogger } from '../src/logger.js'
import { createPool } from '../src/db/pool.js'
import { runMigrations } from '../src/db/migrations.js'
import { createTestDatabase } from './helpers/db.js'

declare module 'vitest' {
  export interface ProvidedContext {
    /** A throwaway, fully migrated database, shared by every test file in this run. */
    databaseUrl: string
    /** Connection URL with privileges to create more throwaway databases. */
    adminDatabaseUrl: string
    /** A Redis server for the tests that exercise the real permission-events subscriber. */
    redisUrl: string
  }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  // Local runs read the repository's .env; CI provides DATABASE_URL directly.
  // loadEnvFile never overrides variables that are already set.
  const envFile = new URL('../../../.env', import.meta.url)
  if (existsSync(envFile)) process.loadEnvFile(envFile)

  const adminUrl = process.env.DATABASE_URL
  if (!adminUrl) {
    throw new Error(
      'DATABASE_URL is not set. Start Postgres (`make infra-up`) and run `make env`, or export DATABASE_URL.',
    )
  }

  const db = await createTestDatabase(adminUrl)
  const pool = createPool({ databaseUrl: db.url, dbPoolMax: 2 }, createLogger('silent'))
  try {
    await runMigrations(pool)
  } finally {
    await pool.end()
  }

  project.provide('databaseUrl', db.url)
  project.provide('adminDatabaseUrl', adminUrl)
  // Only the permission-events test talks to Redis; CI and `make infra-up` both provide one.
  project.provide('redisUrl', process.env.REDIS_URL ?? 'redis://localhost:6380')

  return async () => {
    await db.drop()
  }
}
