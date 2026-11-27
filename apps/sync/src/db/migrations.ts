import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'

import type { Pool } from 'pg'

/** Directory of numbered `.sql` files. `src/db` and `dist/db` are the same depth, so one path serves both. */
export const defaultMigrationsDir = new URL('../../migrations/', import.meta.url)

const FILE_PATTERN = /^\d{4}_[a-z0-9_]+\.sql$/
const LOCK_NAME = 'collab-sync-migrations'

export class MigrationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'MigrationError'
  }
}

/**
 * Apply every not-yet-applied `NNNN_name.sql` file, in order, each in its own transaction.
 *
 *  - Safe to run concurrently: a Postgres advisory lock serialises runners.
 *  - Tamper-evident: a checksum is stored, and editing an already-applied file is an error
 *    (history must be immutable; fix forward with a new file).
 *
 * Returns the names of the migrations applied by this call.
 */
export async function runMigrations(
  pool: Pool,
  dir: URL = defaultMigrationsDir,
): Promise<string[]> {
  const client = await pool.connect()
  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [LOCK_NAME])

    await client.query(`
      CREATE TABLE IF NOT EXISTS sync_schema_migrations (
        name       text        PRIMARY KEY,
        checksum   text        NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `)
    const { rows } = await client.query<{ name: string; checksum: string }>(
      'SELECT name, checksum FROM sync_schema_migrations',
    )
    const applied = new Map(rows.map((row) => [row.name, row.checksum]))

    const files = (await readdir(dir)).filter((file) => FILE_PATTERN.test(file)).sort()
    const ran: string[] = []

    for (const file of files) {
      const sql = await readFile(new URL(file, dir), 'utf8')
      const checksum = createHash('sha256').update(sql).digest('hex')

      const previous = applied.get(file)
      if (previous !== undefined) {
        if (previous !== checksum) {
          throw new MigrationError(
            `Migration ${file} was modified after it was applied. Never edit an applied migration; add a new one.`,
          )
        }
        continue
      }

      try {
        await client.query('BEGIN')
        await client.query(sql)
        await client.query('INSERT INTO sync_schema_migrations (name, checksum) VALUES ($1, $2)', [
          file,
          checksum,
        ])
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK')
        throw new MigrationError(`Migration ${file} failed and was rolled back`, { cause: error })
      }
      ran.push(file)
    }

    return ran
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtext($1))', [LOCK_NAME]).catch(() => undefined)
    client.release()
  }
}
