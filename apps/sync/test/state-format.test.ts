import { randomUUID } from 'node:crypto'

import fc from 'fast-check'
import * as Y from 'yjs'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'

import { createDocumentStore } from '../src/db/document-store.js'
import { createPool, type Pool } from '../src/db/pool.js'
import {
  asV1,
  asV2,
  convertState,
  describeSameDocument,
  encodeDocument,
  mergeStates,
  type EncodedState,
} from '../src/db/state-codec.js'
import { getVersion, hashState, insertVersion, listVersions } from '../src/db/version-store.js'
import { createLogger } from '../src/logger.js'

/**
 * THE TWO STORAGE FORMATS (ADR 0016).
 *
 * The properties here are the ones the whole feature rests on: converting between formats loses
 * nothing, merging gives the same document in either format, and a database holding a mixture of both
 * behaves as if it held one. They are checked on RANDOM editing histories (three people typing and
 * deleting at random places, the way the CRDT tests do), not on hand-picked examples.
 */

type Op = { client: number; kind: 'insert' | 'delete'; at: number; text: string; length: number }

const opArbitrary = fc.record({
  client: fc.integer({ min: 0, max: 2 }),
  kind: fc.constantFrom('insert', 'insert', 'delete'), // more typing than deleting, like a person
  at: fc.nat({ max: 1000 }),
  text: fc.string({ minLength: 1, maxLength: 6 }),
  length: fc.integer({ min: 1, max: 4 }),
}) as fc.Arbitrary<Op>

/** Three clients applying `ops` and syncing as they go; returns the server's document. */
function play(ops: Op[], syncEvery: number): Y.Doc {
  const server = new Y.Doc()
  const clients = [new Y.Doc(), new Y.Doc(), new Y.Doc()]
  const relay = (from: Y.Doc, update: Uint8Array) => {
    Y.applyUpdate(server, update)
    for (const other of clients) if (other !== from) Y.applyUpdate(other, update)
  }
  // Updates are held back and delivered in batches, so edits genuinely happen concurrently.
  const held: Array<[Y.Doc, Uint8Array]> = []
  for (const c of clients) c.on('update', (u: Uint8Array) => held.push([c, u]))
  const flush = () => held.splice(0).forEach(([from, update]) => relay(from, update))
  ops.forEach((op, index) => {
    const text = (clients[op.client] as Y.Doc).getText('t')
    if (op.kind === 'delete' && text.length > 0) text.delete(op.at % text.length, Math.min(op.length, text.length - (op.at % text.length)))
    else text.insert(op.at % (text.length + 1), op.text)
    if (index % syncEvery === syncEvery - 1) flush()
  })
  flush()
  return server
}

const v1 = (doc: Y.Doc): EncodedState => encodeDocument(doc, 1)
const v2 = (doc: Y.Doc): EncodedState => encodeDocument(doc, 2)

describe('converting between the formats', () => {
  it('describes the same document either way, for any editing history', () => {
    fc.assert(
      fc.property(fc.array(opArbitrary, { maxLength: 60 }), fc.integer({ min: 1, max: 8 }), (ops, syncEvery) => {
        const doc = play(ops, syncEvery)
        expect(describeSameDocument(v1(doc), v2(doc))).toBe(true)
        expect(describeSameDocument(v1(doc), convertState(v1(doc), 2))).toBe(true)
        expect(describeSameDocument(v2(doc), convertState(v2(doc), 1))).toBe(true)
      }),
      { numRuns: 150 },
    )
  })

  it('survives a round trip through both formats and back', () => {
    fc.assert(
      fc.property(fc.array(opArbitrary, { maxLength: 60 }), (ops) => {
        const doc = play(ops, 3)
        const there = convertState(v1(doc), 2)
        const back = convertState(there, 1)
        expect(describeSameDocument(v1(doc), back)).toBe(true)
        // and the text is what the editors made
        const copy = new Y.Doc()
        Y.applyUpdate(copy, asV1(there))
        expect(copy.getText('t').toJSON()).toBe(doc.getText('t').toJSON())
      }),
      { numRuns: 100 },
    )
  })

  it('does not change anything when the format already is the one asked for', () => {
    const doc = play([{ client: 0, kind: 'insert', at: 0, text: 'abc', length: 1 }], 1)
    const state = v2(doc)
    expect(convertState(state, 2)).toBe(state)
  })

  it('is much smaller in format 2 for a document that was really edited (scattered inserts and deletes)', () => {
    // A single run of appends would merge into one Yjs item and leave almost no bookkeeping to shrink.
    // Real editing leaves thousands of small items, which is where format 2 earns its keep.
    const doc = new Y.Doc()
    const text = doc.getText('t')
    let seed = 4242
    const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
    for (let i = 0; i < 4_000; i += 1) {
      if (random() < 0.25 && text.length > 20) text.delete(Math.floor(random() * (text.length - 2)), 1 + Math.floor(random() * 2))
      else text.insert(Math.floor(random() * (text.length + 1)), 'abcdefghij'[i % 10] as string)
    }
    expect(v2(doc).bytes.byteLength).toBeLessThan(v1(doc).bytes.byteLength * 0.8)
  })
})

describe('describeSameDocument as a safety check', () => {
  const docWith = (text: string): Y.Doc => {
    const doc = new Y.Doc()
    doc.getText('t').insert(0, text)
    return doc
  }

  it('says no when the content differs', () => {
    expect(describeSameDocument(v2(docWith('one')), v2(docWith('two')))).toBe(false)
  })

  it('says no when the same text came from a different history (different client ids)', () => {
    // Same words, but Yjs identifies every character by who wrote it: these are different documents.
    expect(describeSameDocument(v2(docWith('same')), v2(docWith('same')))).toBe(false)
  })

  it('says no, rather than throwing, for bytes that are not a Yjs update at all', () => {
    const good = v2(docWith('fine'))
    expect(describeSameDocument(good, { bytes: new Uint8Array([9, 9, 9, 9]), format: 2 })).toBe(false)
    expect(describeSameDocument({ bytes: new Uint8Array([1, 2, 3]), format: 1 }, good)).toBe(false)
  })

  it('says no when only a deletion differs', () => {
    const a = docWith('abcdef')
    const b = new Y.Doc()
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a))
    b.getText('t').delete(2, 2)
    expect(describeSameDocument(v1(a), v1(b))).toBe(false)
  })
})

describe('merging in either format', () => {
  it('gives the same document in format 1 and format 2, whichever formats the inputs are in', () => {
    fc.assert(
      fc.property(
        fc.array(opArbitrary, { maxLength: 40 }),
        fc.array(opArbitrary, { maxLength: 40 }),
        fc.constantFrom(1, 2),
        fc.constantFrom(1, 2),
        (first, second, formatA, formatB) => {
          const a = play(first, 2)
          const b = play(second, 2)
          const inFormat = (doc: Y.Doc, f: 1 | 2) => encodeDocument(doc, f)
          const asOne = mergeStates(inFormat(a, formatA), inFormat(b, formatB), 1)
          const asTwo = mergeStates(inFormat(a, formatA), inFormat(b, formatB), 2)
          expect(describeSameDocument(asOne, asTwo)).toBe(true)
          expect(asOne.format).toBe(1)
          expect(asTwo.format).toBe(2)
        },
      ),
      { numRuns: 100 },
    )
  })

  it('keeps everything in both inputs, which is what makes a save unable to lose data', () => {
    fc.assert(
      fc.property(fc.array(opArbitrary, { maxLength: 30 }), fc.array(opArbitrary, { maxLength: 30 }), (first, second) => {
        // Two nodes that each saw different edits of the SAME document, saving into one row.
        const shared = new Y.Doc()
        shared.getText('t').insert(0, 'shared start ')
        const base = Y.encodeStateAsUpdate(shared)
        const left = new Y.Doc()
        const right = new Y.Doc()
        Y.applyUpdate(left, base)
        Y.applyUpdate(right, base)
        for (const op of first) left.getText('t').insert(op.at % (left.getText('t').length + 1), op.text)
        for (const op of second) right.getText('t').insert(op.at % (right.getText('t').length + 1), op.text)

        const merged = mergeStates(encodeDocument(left, 2), encodeDocument(right, 2), 2)
        const result = new Y.Doc()
        Y.applyUpdateV2(result, merged.bytes)

        // The merge equals the two documents synced with each other.
        Y.applyUpdate(left, Y.encodeStateAsUpdate(right))
        expect(result.getText('t').toJSON()).toBe(left.getText('t').toJSON())
      }),
      { numRuns: 100 },
    )
  })
})

describe('a database holding both formats', () => {
  let pool: Pool
  const logger = createLogger('silent')
  const versioning = { autoIntervalMs: 600_000, autoMax: 100, logger }

  beforeAll(() => {
    pool = createPool({ databaseUrl: inject('databaseUrl'), dbPoolMax: 4 }, logger)
  })
  afterAll(async () => {
    await pool.end()
  })

  const docWith = (text: string): Y.Doc => {
    const doc = new Y.Doc()
    doc.getText('t').insert(0, text)
    return doc
  }
  const textOfV1 = (state: Uint8Array | null): string => {
    const doc = new Y.Doc()
    if (state) Y.applyUpdate(doc, state)
    return doc.getText('t').toJSON()
  }
  /** A row as an older release wrote it: format 1. */
  async function legacyRow(id: string, doc: Y.Doc): Promise<void> {
    await pool.query("INSERT INTO document_state (document_id, state, format) VALUES ($1, $2, 1)", [id, Buffer.from(Y.encodeStateAsUpdate(doc))])
  }
  const formatOf = async (id: string): Promise<number> => (await pool.query<{ format: number }>('SELECT format FROM document_state WHERE document_id = $1', [id])).rows[0]!.format

  it('reads a row written in format 1, as format 1 (what Hocuspocus expects)', async () => {
    const store = createDocumentStore(pool, versioning)
    const id = randomUUID()
    await legacyRow(id, docWith('written long ago'))

    expect(textOfV1(await store.load(id))).toBe('written long ago')
  })

  it('writes new rows in format 2, and reads them back as format 1', async () => {
    const store = createDocumentStore(pool, versioning)
    const id = randomUUID()
    await store.save(id, Y.encodeStateAsUpdate(docWith('brand new')))

    expect(await formatOf(id)).toBe(2)
    expect(textOfV1(await store.load(id))).toBe('brand new')
  })

  it('upgrades a format 1 row the next time it is saved, and keeps what was in it', async () => {
    const store = createDocumentStore(pool, versioning)
    const id = randomUUID()
    const old = docWith('old words. ')
    await legacyRow(id, old)
    expect(await formatOf(id)).toBe(1)

    // The live document: has the old words and more.
    const live = new Y.Doc()
    Y.applyUpdate(live, Y.encodeStateAsUpdate(old))
    live.getText('t').insert(live.getText('t').length, 'and new ones')
    await store.save(id, Y.encodeStateAsUpdate(live))

    expect(await formatOf(id)).toBe(2)
    expect(textOfV1(await store.load(id))).toBe('old words. and new ones')
  })

  it('never loses what a stale writer did not know about, even across formats', async () => {
    const store = createDocumentStore(pool, versioning)
    const id = randomUUID()
    const base = docWith('base. ')
    await legacyRow(id, base)
    const nodeA = new Y.Doc()
    const nodeB = new Y.Doc()
    Y.applyUpdate(nodeA, Y.encodeStateAsUpdate(base))
    Y.applyUpdate(nodeB, Y.encodeStateAsUpdate(base))
    nodeA.getText('t').insert(nodeA.getText('t').length, 'A saw this. ')
    nodeB.getText('t').insert(nodeB.getText('t').length, 'B saw this. ')

    await store.save(id, Y.encodeStateAsUpdate(nodeA))
    await store.save(id, Y.encodeStateAsUpdate(nodeB)) // never heard of A's edit

    const text = textOfV1(await store.load(id))
    expect(text).toContain('A saw this. ')
    expect(text).toContain('B saw this. ')
    expect(text).toContain('base. ')
  })

  it('can be told to keep writing format 1 (the first step of a rolling upgrade), and still reads format 2', async () => {
    const writer2 = createDocumentStore(pool, versioning)
    const writer1 = createDocumentStore(pool, versioning, { format: 1 })
    const id = randomUUID()
    await writer2.save(id, Y.encodeStateAsUpdate(docWith('in format two. ')))
    expect(await formatOf(id)).toBe(2)

    const live = new Y.Doc()
    Y.applyUpdate(live, (await writer1.load(id))!)
    live.getText('t').insert(live.getText('t').length, 'then format one.')
    await writer1.save(id, Y.encodeStateAsUpdate(live))

    expect(await formatOf(id)).toBe(1)
    expect(textOfV1(await writer1.load(id))).toBe('in format two. then format one.')
  })

  it('keeps an automatic version in the format the replaced row was stored in, and previews it the same either way', async () => {
    const store = createDocumentStore(pool, { ...versioning, autoIntervalMs: 1 })
    const id = randomUUID()
    const first = docWith('first version')
    await store.save(id, Y.encodeStateAsUpdate(first))
    await pool.query("UPDATE document_state SET updated_at = updated_at - interval '1 hour', created_at = created_at - interval '1 hour' WHERE document_id = $1", [id])
    const live = new Y.Doc()
    Y.applyUpdate(live, Y.encodeStateAsUpdate(first))
    live.getText('t').insert(0, 'second: ')
    await store.save(id, Y.encodeStateAsUpdate(live))

    const [kept] = await listVersions(pool, id, 5)
    const found = await getVersion(pool, id, kept!.id)
    expect(textOfV1(found!.state)).toBe('first version')
    const row = (await pool.query<{ format: number }>('SELECT format FROM document_versions WHERE id = $1', [kept!.id])).rows[0]!
    expect(row.format).toBe(2)
  })

  it('gives a state the same identity whichever format it is stored in', () => {
    const doc = docWith('identity')
    expect(hashState(asV1(v1(doc)), 1).equals(hashState(asV2(v1(doc)), 2))).toBe(true)
    expect(hashState(Y.encodeStateAsUpdate(doc), 1).equals(hashState(Y.encodeStateAsUpdateV2(doc), 2))).toBe(true)
  })

  it('can record a damaged state as a version, identified by its bytes', async () => {
    const id = randomUUID()
    const damaged = new Uint8Array([1, 2, 3, 4, 5])
    const saved = await insertVersion(pool, { documentId: id, kind: 'named', label: 'Damaged', state: damaged, capturedAt: new Date(), createdBy: { id: 'u', name: 'U' } })
    expect(saved.bytes).toBe(5)
    expect(hashState(damaged, 1)).toEqual(hashState(damaged, 2)) // no canonical form: just the bytes, whichever format it claims
  })
})
