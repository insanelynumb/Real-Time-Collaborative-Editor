import { randomBytes } from 'node:crypto'

import pg from 'pg'

export interface TestDatabase {
  /** Connection URL of the throwaway database. */
  url: string
  drop(): Promise<void>
}

/**
 * Create an empty, uniquely named database next to the one `adminUrl` points at, so
 * tests never touch development data and can never collide with each other.
 */
export async function createTestDatabase(adminUrl: string): Promise<TestDatabase> {
  const name = `collab_sync_test_${randomBytes(5).toString('hex')}`
  const admin = new pg.Client({ connectionString: adminUrl })
  await admin.connect()
  try {
    await admin.query(`CREATE DATABASE ${name}`)
  } finally {
    await admin.end()
  }

  const url = new URL(adminUrl)
  url.pathname = `/${name}`

  return {
    url: url.toString(),
    async drop() {
      const client = new pg.Client({ connectionString: adminUrl })
      await client.connect()
      try {
        await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
      } finally {
        await client.end()
      }
    },
  }
}
