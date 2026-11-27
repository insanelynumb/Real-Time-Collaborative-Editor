import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'

import { ConfigError, loadConfig } from '../src/config.js'
import { createDocumentStore } from '../src/db/document-store.js'
import { createPool } from '../src/db/pool.js'
import { createLogger } from '../src/logger.js'
import { importRooms, readLegacyRooms } from './legacy/import.js'

/**
 * One-time migration of the legacy Quill rooms into the new Yjs documents.
 *
 *   pnpm --filter @collab/sync run import-legacy --dry-run
 *   pnpm --filter @collab/sync run import-legacy
 *   pnpm --filter @collab/sync run import-legacy --sqlite /path/to/db.sqlite3
 *
 * Reads the old SQLite file read-only. Never overwrites a document that already exists.
 */
const { values } = parseArgs({
  // pnpm forwards a literal `--` separator to the script when one is typed; ignore it.
  args: process.argv.slice(2).filter((arg) => arg !== '--'),
  options: {
    sqlite: { type: 'string' },
    'dry-run': { type: 'boolean', default: false },
  },
})

const defaultSqlite = fileURLToPath(new URL('../../../.local/legacy/db.sqlite3', import.meta.url))
const sqlitePath = values.sqlite ?? defaultSqlite
const dryRun = values['dry-run']

try {
  const config = loadConfig()
  const pool = createPool(config, createLogger('silent'))
  try {
    const rooms = readLegacyRooms(sqlitePath)
    console.log(`Read ${rooms.length} legacy room(s) from ${sqlitePath}${dryRun ? '  [dry run: nothing is written]' : ''}\n`)

    const results = await importRooms(rooms, createDocumentStore(pool), { dryRun })

    for (const result of results) {
      const mark = { imported: '+', 'would-import': '~', skipped: '-', failed: '!' }[result.outcome]
      console.log(`  ${mark} ${result.outcome.padEnd(12)} ${result.room}${result.reason ? `   (${result.reason})` : ''}`)
    }

    const count = (outcome: string) => results.filter((r) => r.outcome === outcome).length
    console.log(
      `\n${count('imported')} imported, ${count('would-import')} would import, ${count('skipped')} skipped, ${count('failed')} failed`,
    )
    if (count('failed') > 0) process.exitCode = 1
  } finally {
    await pool.end()
  }
} catch (error) {
  console.error(error instanceof ConfigError ? error.message : error)
  process.exitCode = 1
}
