import { randomUUID } from 'node:crypto'

import * as Y from 'yjs'
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest'

import { compactStates, describeReport, formatBytes } from '../src/db/compaction.js'
import { createDocumentStore } from '../src/db/document-store.js'
import { createPool, type Pool } from '../src/db/pool.js'
import { encodeDocument, type EncodedState, type StateFormat } from '../src/db/state-codec.js'
import { createTestDatabase, type TestDatabase } from './helpers/db.js'
import { runMigrations } from '../src/db/migrations.js'
import { getVersion, hashState } from '../src/db/version-store.js'
import { createLogger } from '../src/logger.js'

/**
 * COMPACTION (ADR 0016) against a real Postgres. Each test gets its own empty database, so the counts in
 * a report are exactly the rows the test made.
 */

let db: TestDatabase
let pool: Pool
const logger = createLogger('silent')

beforeAll(async () => {
  db = await createTestDatabase(inject('adminDatabaseUrl'))
  pool = createPool({ databaseUrl: db.url, dbPoolMax: 6 }, logger)
  await runMigrations(pool)
})
afterAll(async () => {
  await pool.end()
  await db.drop()
})
beforeEach(async () => {
  await pool.query('TRUNCATE document_state, document_versions')
})

/** A document that was really edited: scattered inserts and deletes, so it has plenty to compact. */
function editedDocument(ops = 600, seed = 7): Y.Doc {
  const doc = new Y.Doc()
  const text = doc.getText('t')
  let state = seed
  const random = () => (state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
  for (let i = 0; i < ops; i += 1) {
    if (random() < 0.25 && text.length > 20) text.delete(Math.floor(random() * (text.length - 2)), 1 + Math.floor(random() * 2))
    else text.insert(Math.floor(random() * (text.length + 1)), 'abcdefghij'[i % 10] as string)
  }
  return doc
}
const textOf = (state: Uint8Array): string => {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, state)
  return doc.getText('t').toJSON()
}

async function insertLegacyDocument(doc: Y.Doc, id = randomUUID()): Promise<string> {
  await pool.query('INSERT INTO document_state (document_id, state, format) VALUES ($1, $2, 1)', [id, Buffer.from(Y.encodeStateAsUpdate(doc))])
  return id
}
async function insertLegacyVersion(documentId: string, doc: Y.Doc): Promise<string> {
  const bytes = Y.encodeStateAsUpdate(doc)
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO document_versions (document_id, kind, label, state, format, state_hash, bytes, captured_at)
     VALUES ($1, 'named', 'Old', $2, 1, $3, $4, now()) RETURNING id`,
    [documentId, Buffer.from(bytes), Buffer.from('legacy-hash-of-format-1-bytes'), bytes.byteLength],
  )
  return rows[0]!.id
}
const rowOf = async (id: string) =>
  (await pool.query<{ state: Buffer; format: number; updated_at: Date }>('SELECT state, format, updated_at FROM document_state WHERE document_id = $1', [id])).rows[0]!

describe('compaction', () => {
  it('converts documents to format 2 without changing what they say, and reports the saving', async () => {
    const doc = editedDocument()
    const id = await insertLegacyDocument(doc)
    const before = (await rowOf(id)).state.byteLength

    const report = await compactStates(pool)

    expect(report.documents).toMatchObject({ examined: 1, converted: 1, notSmaller: 0, changedMeanwhile: 0, failedVerification: 0, bytesBefore: before })
    expect(report.documents.bytesAfter).toBeLessThan(before * 0.8)
    const row = await rowOf(id)
    expect(row.format).toBe(2)
    expect(row.state.byteLength).toBe(report.documents.bytesAfter)
    // What the service would load is the same document, down to every character's identity.
    const loaded = await createDocumentStore(pool).load(id)
    expect(textOf(loaded!)).toBe(doc.getText('t').toJSON())
    const reloaded = new Y.Doc()
    Y.applyUpdate(reloaded, loaded!)
    expect(Buffer.from(Y.encodeStateVector(reloaded)).equals(Buffer.from(Y.encodeStateVector(doc)))).toBe(true)
  })

  it('does nothing the second time', async () => {
    await insertLegacyDocument(editedDocument())
    await compactStates(pool)

    const again = await compactStates(pool)

    expect(again.documents).toMatchObject({ examined: 0, converted: 0 })
  })

  it('does not change updated_at, because converting is not an edit (automatic versions are timed from it)', async () => {
    const id = await insertLegacyDocument(editedDocument())
    await pool.query("UPDATE document_state SET updated_at = '2026-01-02T03:04:05Z' WHERE document_id = $1", [id])

    await compactStates(pool)

    expect((await rowOf(id)).updated_at.toISOString()).toBe('2026-01-02T03:04:05.000Z')
  })

  it('looks but does not touch anything in a dry run', async () => {
    const id = await insertLegacyDocument(editedDocument())
    const before = await rowOf(id)

    const report = await compactStates(pool, { dryRun: true })

    expect(report.dryRun).toBe(true)
    expect(report.documents).toMatchObject({ examined: 1, converted: 1 })
    const after = await rowOf(id)
    expect(after.format).toBe(1)
    expect(after.state.equals(before.state)).toBe(true)
  })

  it('converts saved versions too, and records their identity in the canonical form', async () => {
    const doc = editedDocument()
    const id = await insertLegacyDocument(doc)
    const versionId = await insertLegacyVersion(id, doc)

    const report = await compactStates(pool)

    expect(report.versions).toMatchObject({ examined: 1, converted: 1 })
    const row = (await pool.query<{ format: number; state_hash: Buffer; bytes: number; state: Buffer }>('SELECT format, state_hash, bytes, state FROM document_versions WHERE id = $1', [versionId])).rows[0]!
    expect(row.format).toBe(2)
    expect(row.bytes).toBe(row.state.byteLength)
    expect(row.state_hash.equals(hashState(Y.encodeStateAsUpdate(doc), 1))).toBe(true) // the same identity as the original bytes have in the canonical form
    const found = await getVersion(pool, id, versionId)
    expect(textOf(found!.state)).toBe(doc.getText('t').toJSON()) // the preview reads it as it always did
  })

  it('works through more rows than fit in one batch, none skipped and none repeated', async () => {
    for (let n = 0; n < 7; n += 1) await insertLegacyDocument(editedDocument(200, n + 1))

    const report = await compactStates(pool, { batchSize: 3 })

    expect(report.documents).toMatchObject({ examined: 7, converted: 7 })
    expect((await pool.query('SELECT 1 FROM document_state WHERE format = 1')).rowCount).toBe(0)
  })

  it('can convert back to format 1 (the way out, if format 2 ever has to be abandoned)', async () => {
    const doc = editedDocument()
    const id = await insertLegacyDocument(doc)
    await compactStates(pool)

    const back = await compactStates(pool, { target: 1 })

    expect(back.documents).toMatchObject({ examined: 1, converted: 1 })
    expect((await rowOf(id)).format).toBe(1)
    expect(textOf((await createDocumentStore(pool).load(id))!)).toBe(doc.getText('t').toJSON())
  })

  it('leaves alone a document too small for format 2 to help, and says so', async () => {
    const id = await insertLegacyDocument(new Y.Doc()) // nothing in it: a couple of bytes
    const before = await rowOf(id)

    const report = await compactStates(pool)

    expect(report.documents).toMatchObject({ examined: 1, converted: 0, notSmaller: 1 })
    expect((await rowOf(id)).state.equals(before.state)).toBe(true)
  })

  it('never overwrites a save that lands while a row is being converted, and tells you to run it again', async () => {
    const doc = editedDocument()
    const id = await insertLegacyDocument(doc)
    const store = createDocumentStore(pool)
    const newer = new Y.Doc()
    Y.applyUpdate(newer, Y.encodeStateAsUpdate(doc))
    newer.getText('t').insert(0, 'EDITED WHILE COMPACTING: ')

    const report = await compactStates(pool, {
      // Between proving the conversion and replacing the row, someone saves the document.
      beforeReplace: async (table) => {
        if (table === 'document_state') await store.save(id, Y.encodeStateAsUpdate(newer))
      },
    })

    expect(report.documents).toMatchObject({ examined: 1, converted: 0, changedMeanwhile: 1 })
    // The newer text is there: the older converted copy did not replace it.
    expect(textOf((await store.load(id))!)).toBe(newer.getText('t').toJSON())
    expect(textOf((await store.load(id))!).startsWith('EDITED WHILE COMPACTING: ')).toBe(true)
  })

  it('skips a row whose bytes are not a Yjs update, leaves it exactly as it was, and carries on with the rest', async () => {
    const good = await insertLegacyDocument(editedDocument(300, 3))
    const bad = randomUUID()
    const garbage = Buffer.from([1, 2, 3, 4, 5, 6])
    await pool.query('INSERT INTO document_state (document_id, state, format) VALUES ($1, $2, 1)', [bad, garbage])
    const alsoGood = await insertLegacyDocument(editedDocument(300, 4))

    const report = await compactStates(pool)

    expect(report.documents).toMatchObject({ examined: 3, converted: 2, failedVerification: 1 })
    expect((await rowOf(bad)).state.equals(garbage)).toBe(true)
    expect((await rowOf(bad)).format).toBe(1)
    expect((await rowOf(good)).format).toBe(2)
    expect((await rowOf(alsoGood)).format).toBe(2)
  })

  it('refuses a conversion that changes the document, and leaves the row exactly as it was', async () => {
    const id = await insertLegacyDocument(editedDocument())
    const before = await rowOf(id)
    // A converter with a bug: it produces a perfectly valid format 2 state, of a DIFFERENT document.
    const wrong = (_state: EncodedState, to: StateFormat): EncodedState => encodeDocument(editedDocument(40, 99), to)

    const report = await compactStates(pool, { convert: wrong })

    expect(report.documents).toMatchObject({ examined: 1, converted: 0, failedVerification: 1 })
    const after = await rowOf(id)
    expect(after.format).toBe(1)
    expect(after.state.equals(before.state)).toBe(true)
  })

  it('refuses a conversion that changes even one character', async () => {
    const doc = editedDocument()
    const id = await insertLegacyDocument(doc)
    const addsOneCharacter = (_state: EncodedState, to: StateFormat): EncodedState => {
      const copy = new Y.Doc()
      Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc))
      const text = copy.getText('t')
      text.insert(text.length, '!') // the smallest change there is
      return encodeDocument(copy, to)
    }

    const report = await compactStates(pool, { convert: addsOneCharacter })

    expect(report.documents).toMatchObject({ converted: 0, failedVerification: 1 })
    expect((await rowOf(id)).format).toBe(1)
  })

  it('describes a report in plain words, and calls growth growth (a rollback makes rows larger)', async () => {
    await insertLegacyDocument(editedDocument())
    const text = describeReport(await compactStates(pool))
    expect(text).toContain('Converting to format 2')
    expect(text).toMatch(/documents: 1 examined, 1 converted, .* -> .* \(\d+% smaller\)/)
    const back = describeReport(await compactStates(pool, { target: 1 }))
    expect(back).toMatch(/\(\d+% larger\)/)
    expect(back).not.toMatch(/-\d+%/)
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2.0 KB')
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB')
  })
})
