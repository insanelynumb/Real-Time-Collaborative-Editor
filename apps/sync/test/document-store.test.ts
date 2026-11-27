import { randomUUID } from 'node:crypto'

import * as Y from 'yjs'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'

import { createDocumentStore, type DocumentStore } from '../src/db/document-store.js'
import { createPool, type Pool } from '../src/db/pool.js'
import { InvalidDocumentIdError } from '../src/document-id.js'
import { createLogger } from '../src/logger.js'

const textOf = (state: Uint8Array | null): string => {
  const doc = new Y.Doc()
  if (state) Y.applyUpdate(doc, state)
  return doc.getText('t').toJSON()
}

describe('document store', () => {
  let pool: Pool
  let store: DocumentStore

  beforeAll(() => {
    pool = createPool({ databaseUrl: inject('databaseUrl'), dbPoolMax: 8 }, createLogger('silent'))
    store = createDocumentStore(pool)
  })
  afterAll(async () => {
    await pool.end()
  })

  it('returns null for a document that was never saved', async () => {
    expect(await store.load(randomUUID())).toBeNull()
  })

  it('round-trips the exact bytes that were saved', async () => {
    const id = randomUUID()
    const doc = new Y.Doc()
    doc.getText('t').insert(0, 'hello world')
    const state = Y.encodeStateAsUpdate(doc)

    await store.save(id, state)

    const loaded = await store.load(id)
    expect(loaded).not.toBeNull()
    expect(Buffer.compare(Buffer.from(loaded ?? []), Buffer.from(state))).toBe(0)
  })

  it('returns a plain Uint8Array, never a Buffer', async () => {
    // Hocuspocus silently ignores a load result that fails `instanceof Uint8Array`, which a
    // Buffer does in any other JavaScript realm. The document would open empty.
    const id = randomUUID()
    await store.save(id, Y.encodeStateAsUpdate(new Y.Doc()))

    const loaded = await store.load(id)

    expect(loaded?.constructor).toBe(Uint8Array)
  })

  it.each(['not-a-uuid', '', 'ABCDEF01-2345-4678-89AB-CDEF01234567', "x'; DROP TABLE document_state;--"])(
    'refuses the invalid or non-canonical document id %j',
    async (id) => {
      await expect(store.load(id)).rejects.toThrow(InvalidDocumentIdError)
      await expect(store.save(id, new Uint8Array())).rejects.toThrow(InvalidDocumentIdError)
    },
  )

  describe('saving is merge-safe', () => {
    it('keeps edits from two writers that never saw each other', async () => {
      const id = randomUUID()
      const a = new Y.Doc()
      const b = new Y.Doc()
      a.getText('t').insert(0, 'from-A ')
      b.getText('t').insert(0, 'from-B ')

      await store.save(id, Y.encodeStateAsUpdate(a))
      await store.save(id, Y.encodeStateAsUpdate(b))

      const text = textOf(await store.load(id))
      expect(text).toContain('from-A')
      expect(text).toContain('from-B')
    })

    it('never lets a stale writer erase newer edits already stored', async () => {
      const id = randomUUID()
      const doc = new Y.Doc()
      doc.getText('t').insert(0, 'first ')
      const staleSnapshot = Y.encodeStateAsUpdate(doc) // what a lagging node still holds
      doc.getText('t').insert(6, 'second')
      await store.save(id, Y.encodeStateAsUpdate(doc)) // the up-to-date node saved first

      await store.save(id, staleSnapshot) // ...then the stale node saves

      expect(textOf(await store.load(id))).toBe('first second')
    })

    it('does not resurrect deleted content (garbage-collected size is preserved)', async () => {
      // Regression guard for argument order in Y.mergeUpdates. Merging [stored, incoming]
      // makes a document that has deleted 4,980 of 5,000 characters grow back to ~5 KB.
      const id = randomUUID()
      const doc = new Y.Doc()
      const text = doc.getText('t')
      text.insert(0, 'x'.repeat(5000))
      await store.save(id, Y.encodeStateAsUpdate(doc)) // stored while the text still exists
      text.delete(10, 4980)

      await store.save(id, Y.encodeStateAsUpdate(doc)) // the compacted, live state

      const stored = await store.load(id)
      expect(textOf(stored)).toHaveLength(20)
      expect(stored?.byteLength).toBeLessThan(200)
    })

    it('serialises concurrent saves of the same document without losing any edit', async () => {
      const id = randomUUID()
      const writers = Array.from({ length: 6 }, (_, i) => {
        const doc = new Y.Doc()
        doc.getText('t').insert(0, `[writer-${i}]`)
        return Y.encodeStateAsUpdate(doc)
      })

      await Promise.all(writers.map((state) => store.save(id, state)))

      const text = textOf(await store.load(id))
      for (let i = 0; i < writers.length; i++) expect(text).toContain(`[writer-${i}]`)
    })
  })
})
