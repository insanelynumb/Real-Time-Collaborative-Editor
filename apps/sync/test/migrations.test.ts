import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'

import { createPool, type Pool } from '../src/db/pool.js'
import { MigrationError, runMigrations } from '../src/db/migrations.js'
import { createLogger } from '../src/logger.js'
import { createTestDatabase, type TestDatabase } from './helpers/db.js'

describe('runMigrations', () => {
  let db: TestDatabase
  let pool: Pool
  const dirs: string[] = []

  beforeAll(async () => {
    db = await createTestDatabase(inject('adminDatabaseUrl'))
    pool = createPool({ databaseUrl: db.url, dbPoolMax: 5 }, createLogger('silent'))
  })

  afterAll(async () => {
    await pool.end()
    await db.drop()
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
  })

  async function migrationsDir(files: Record<string, string>): Promise<URL> {
    const dir = await mkdtemp(join(tmpdir(), 'sync-migrations-'))
    dirs.push(dir)
    await Promise.all(Object.entries(files).map(([name, sql]) => writeFile(join(dir, name), sql)))
    return pathToFileURL(`${dir}/`)
  }

  const tableExists = async (name: string): Promise<boolean> => {
    const { rows } = await pool.query<{ exists: boolean }>('SELECT to_regclass($1) IS NOT NULL AS exists', [name])
    return rows[0]?.exists === true
  }

  it('applies pending migrations in order, then does nothing on the second run', async () => {
    const dir = await migrationsDir({
      '0001_first.sql': 'CREATE TABLE m_first (id int);',
      '0002_second.sql': 'CREATE TABLE m_second (id int);',
      'notes.txt': 'ignored: not a migration file',
    })

    expect(await runMigrations(pool, dir)).toEqual(['0001_first.sql', '0002_second.sql'])
    expect(await tableExists('m_first')).toBe(true)
    expect(await tableExists('m_second')).toBe(true)
    expect(await runMigrations(pool, dir)).toEqual([])
  })

  it('applies only the new files when more are added later', async () => {
    const dir = await migrationsDir({ '0001_a.sql': 'CREATE TABLE inc_a (id int);' })
    await runMigrations(pool, dir)
    await writeFile(new URL('0002_b.sql', dir), 'CREATE TABLE inc_b (id int);')

    expect(await runMigrations(pool, dir)).toEqual(['0002_b.sql'])
  })

  it('rolls a failing migration back completely and reports which file failed', async () => {
    const dir = await migrationsDir({
      '0001_bad.sql': 'CREATE TABLE half_done (id int); SELECT * FROM table_that_does_not_exist;',
    })

    await expect(runMigrations(pool, dir)).rejects.toThrow(/0001_bad\.sql failed and was rolled back/)
    expect(await tableExists('half_done')).toBe(false)
  })

  it('refuses to run when an already-applied migration was edited', async () => {
    const dir = await migrationsDir({ '0001_x.sql': 'CREATE TABLE tamper_x (id int);' })
    await runMigrations(pool, dir)
    await writeFile(new URL('0001_x.sql', dir), 'CREATE TABLE tamper_x (id int, extra int);')

    await expect(runMigrations(pool, dir)).rejects.toThrow(MigrationError)
    await expect(runMigrations(pool, dir)).rejects.toThrow(/modified after it was applied/)
  })

  it('is safe when several runners start at the same moment', async () => {
    const dir = await migrationsDir({ '0001_race.sql': 'CREATE TABLE race_t (id int);' })

    const results = await Promise.all([1, 2, 3, 4].map(() => runMigrations(pool, dir)))

    // Exactly one runner applied it; the rest saw it already applied. No errors.
    expect(results.flat()).toEqual(['0001_race.sql'])
  })
})
