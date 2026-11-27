import * as Y from 'yjs'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

/**
 * PURE CRDT PROPERTY TEST: no network, no server.
 *
 * This is the guarantee the whole architecture rests on. N replicas edit independently
 * (partitioned), occasionally sync with each other using the real state-vector protocol,
 * with updates delivered in arbitrary order and sometimes more than once. After everyone
 * finally syncs, every replica MUST hold an identical document.
 */

type Edit =
  | { kind: 'insert'; peer: number; pos: number; text: string }
  | { kind: 'delete'; peer: number; pos: number; len: number }
  | { kind: 'format'; peer: number; pos: number; len: number; bold: boolean }
  | { kind: 'setKey'; peer: number; key: string; value: number }
  | { kind: 'sync'; a: number; b: number }

const PEERS = 3

const peer = fc.nat(PEERS - 1)

const edit: fc.Arbitrary<Edit> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ kind: fc.constant('insert' as const), peer, pos: fc.nat(80), text: fc.string({ minLength: 1, maxLength: 6 }) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('delete' as const), peer, pos: fc.nat(80), len: fc.integer({ min: 1, max: 8 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('format' as const), peer, pos: fc.nat(80), len: fc.integer({ min: 1, max: 8 }), bold: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('setKey' as const), peer, key: fc.constantFrom('a', 'b', 'c'), value: fc.nat(1000) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('sync' as const), a: peer, b: peer }) },
)

/** Exchange only what each side is missing, exactly like the real sync handshake. */
function syncPair(a: Y.Doc, b: Y.Doc): void {
  const toB = Y.encodeStateAsUpdate(a, Y.encodeStateVector(b))
  const toA = Y.encodeStateAsUpdate(b, Y.encodeStateVector(a))
  Y.applyUpdate(b, toB)
  Y.applyUpdate(a, toA)
}

/**
 * Keep exchanging until everyone is quiet, like the real server relaying every update.
 *
 * Why this is needed: when a replica RECEIVES a change to formatted text, Yjs runs a local
 * cleanup that deletes redundant formatting markers. That produces NEW updates which the
 * other replicas have not seen yet. Until they are exchanged, replicas differ only in those
 * markers (never in content). Cleanup only ever deletes, so this settles quickly.
 */
function settle(docs: Y.Doc[]): void {
  for (let pass = 0; pass < 8; pass++) {
    for (let i = 0; i < docs.length; i++) {
      for (let j = i + 1; j < docs.length; j++) syncPair(docs[i] as Y.Doc, docs[j] as Y.Doc)
    }
  }
}

/** Deterministic PRNG so a failing example is reproducible from fast-check's printed seed. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function snapshot(doc: Y.Doc): unknown {
  return { text: doc.getText('t').toDelta() as unknown, map: doc.getMap('m').toJSON() as unknown }
}

describe('CRDT convergence (property-based)', () => {
  it('replicas converge after arbitrary edits, partitions, reordering and duplicate delivery', () => {
    fc.assert(
      fc.property(fc.array(edit, { minLength: 1, maxLength: 60 }), fc.integer(), (edits, shuffleSeed) => {
        const docs = Array.from({ length: PEERS }, () => new Y.Doc())
        const rng = mulberry32(shuffleSeed)
        const allUpdates: Uint8Array[] = []
        docs.forEach((doc) => doc.on('update', (update: Uint8Array) => allUpdates.push(update)))

        for (const e of edits) {
          const doc = docs[e.kind === 'sync' ? e.a : e.peer] as Y.Doc
          const text = doc.getText('t')
          if (e.kind === 'insert') text.insert(Math.min(e.pos, text.length), e.text)
          else if (e.kind === 'delete' && text.length > 0) {
            const pos = e.pos % text.length
            text.delete(pos, Math.min(e.len, text.length - pos))
          } else if (e.kind === 'format' && text.length > 0) {
            const pos = e.pos % text.length
            text.format(pos, Math.min(e.len, text.length - pos), { bold: e.bold })
          } else if (e.kind === 'setKey') doc.getMap('m').set(e.key, e.value)
          else if (e.kind === 'sync') syncPair(docs[e.a] as Y.Doc, docs[e.b] as Y.Doc)
        }

        // Final delivery: every recorded update reaches every replica, in a shuffled order,
        // with ~30% delivered twice. Order and duplication must not matter.
        const deliveries = allUpdates.flatMap((u) => (rng() < 0.3 ? [u, u] : [u]))
        for (const doc of docs) {
          const shuffled = [...deliveries].sort(() => rng() - 0.5)
          for (const update of shuffled) Y.applyUpdate(doc, update)
        }

        // Content has already converged: same characters and same map, whatever the order.
        const contents = docs.map((d) => ({ text: d.getText('t').toJSON(), map: d.getMap('m').toJSON() }))
        for (const other of contents.slice(1)) expect(other).toEqual(contents[0])

        // And after the replicas finish exchanging, even formatting metadata is identical.
        settle(docs)
        const [first, ...rest] = docs.map(snapshot)
        for (const other of rest) expect(other).toEqual(first)
      }),
      { numRuns: 300 },
    )
  })

  it('syncing by state vector alone is enough: no update log is needed to converge', () => {
    fc.assert(
      fc.property(fc.array(edit, { minLength: 1, maxLength: 60 }), (edits) => {
        const docs = Array.from({ length: PEERS }, () => new Y.Doc())

        for (const e of edits) {
          if (e.kind === 'sync') continue // ignore mid-run syncs: pure partition, then one heal
          const doc = docs[e.peer] as Y.Doc
          const text = doc.getText('t')
          if (e.kind === 'insert') text.insert(Math.min(e.pos, text.length), e.text)
          else if (e.kind === 'delete' && text.length > 0) text.delete(e.pos % text.length, 1)
          else if (e.kind === 'setKey') doc.getMap('m').set(e.key, e.value)
        }

        // Heal the partition: a full mesh of pairwise syncs, twice (second pass relays transitively).
        for (let pass = 0; pass < 2; pass++) {
          for (let i = 0; i < PEERS; i++) for (let j = i + 1; j < PEERS; j++) syncPair(docs[i] as Y.Doc, docs[j] as Y.Doc)
        }

        const [first, ...rest] = docs.map(snapshot)
        for (const other of rest) expect(other).toEqual(first)
      }),
      { numRuns: 200 },
    )
  })

  it('applying the same update repeatedly changes nothing (idempotence)', () => {
    const source = new Y.Doc()
    source.getText('t').insert(0, 'hello')
    const update = Y.encodeStateAsUpdate(source)
    const target = new Y.Doc()

    for (let i = 0; i < 5; i++) Y.applyUpdate(target, update)

    expect(target.getText('t').toJSON()).toBe('hello')
  })
})
