import { randomUUID } from 'node:crypto'

import * as Y from 'yjs'
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest'

import { createDocumentStore, type DocumentStore } from '../src/db/document-store.js'
import { createPool, type Pool } from '../src/db/pool.js'
import {
  countVersions,
  decideAutoSnapshot,
  deleteVersion,
  getVersion,
  hashState,
  insertVersion,
  listVersions,
  pruneVersions,
} from '../src/db/version-store.js'
import { createLogger, type Logger } from '../src/logger.js'

const at = (iso: string) => new Date(iso)

describe('decideAutoSnapshot', () => {
  const base = {
    now: at('2026-12-03T12:00:00Z'),
    intervalMs: 10 * 60_000,
    documentCreatedAt: at('2026-12-03T09:00:00Z'),
    lastVersionCreatedAt: at('2026-12-03T11:00:00Z') as Date | null,
    alreadyInHistory: false,
  }

  it('keeps the replaced state once the history is older than the interval', () => {
    expect(decideAutoSnapshot(base)).toBe(true)
  })

  it('waits while the history was added to recently', () => {
    expect(decideAutoSnapshot({ ...base, lastVersionCreatedAt: at('2026-12-03T11:55:00Z') })).toBe(false)
  })

  it('acts exactly at the interval, not a moment before', () => {
    expect(decideAutoSnapshot({ ...base, lastVersionCreatedAt: at('2026-12-03T11:50:00Z') })).toBe(true)
    expect(decideAutoSnapshot({ ...base, lastVersionCreatedAt: at('2026-12-03T11:50:00.001Z') })).toBe(false)
  })

  it('never keeps a state that is already in the history', () => {
    expect(decideAutoSnapshot({ ...base, alreadyInHistory: true })).toBe(false)
  })

  it('is switched off by an interval of zero or less', () => {
    expect(decideAutoSnapshot({ ...base, intervalMs: 0 })).toBe(false)
    expect(decideAutoSnapshot({ ...base, intervalMs: -1 })).toBe(false)
  })

  it('measures a document with no history from its creation, so a brand-new document gets no version of its first seconds', () => {
    const fresh = { ...base, lastVersionCreatedAt: null }
    expect(decideAutoSnapshot({ ...fresh, documentCreatedAt: at('2026-12-03T11:59:30Z') })).toBe(false)
    expect(decideAutoSnapshot({ ...fresh, documentCreatedAt: at('2026-12-03T11:00:00Z') })).toBe(true)
  })
})

describe('version history in the database', () => {
  let pool: Pool
  const silent = createLogger('silent')

  beforeAll(() => {
    pool = createPool({ databaseUrl: inject('databaseUrl'), dbPoolMax: 8 }, silent)
  })
  afterAll(async () => {
    await pool.end()
  })

  /** A document state with `text` in it. Each call yields different bytes, so it is a different state. */
  const stateWith = (text: string): Uint8Array => {
    const doc = new Y.Doc()
    doc.getText('t').insert(0, text)
    return Y.encodeStateAsUpdate(doc)
  }
  const textOf = (state: Uint8Array): string => {
    const doc = new Y.Doc()
    Y.applyUpdate(doc, state)
    return doc.getText('t').toJSON()
  }
  /** One live document that is edited over time, like a real session: each call returns its full state. */
  const liveDocument = () => {
    const doc = new Y.Doc()
    return (text: string): Uint8Array => {
      const ytext = doc.getText('t')
      ytext.delete(0, ytext.length)
      ytext.insert(0, text)
      return Y.encodeStateAsUpdate(doc)
    }
  }

  /** Pretend `ms` have passed since the document's history and rows were written. */
  async function ageBy(documentId: string, ms: number) {
    const interval = `${ms} milliseconds`
    await pool.query('UPDATE document_versions SET created_at = created_at - $2::interval WHERE document_id = $1', [documentId, interval])
    await pool.query('UPDATE document_state SET created_at = created_at - $2::interval, updated_at = updated_at - $2::interval WHERE document_id = $1', [documentId, interval])
  }

  const autos = async (id: string) => (await listVersions(pool, id, 50)).filter((v) => v.kind === 'auto')

  describe('the version rows', () => {
    it('round-trips the exact bytes and who saved them', async () => {
      const id = randomUUID()
      const state = stateWith('the first draft')
      const saved = await insertVersion(pool, {
        documentId: id,
        kind: 'named',
        label: 'First draft',
        state,
        capturedAt: at('2026-12-03T10:00:00Z'),
        createdBy: { id: 'user-1', name: 'Alice' },
      })

      const found = await getVersion(pool, id, saved.id)

      expect(found?.meta).toEqual({
        id: saved.id,
        kind: 'named',
        label: 'First draft',
        capturedAt: at('2026-12-03T10:00:00Z'),
        createdBy: { id: 'user-1', name: 'Alice' },
        bytes: state.byteLength,
      })
      expect(textOf(found!.state)).toBe('the first draft')
      expect(found!.state).toBeInstanceOf(Uint8Array)
    })

    it('has no author for the server’s own snapshots', async () => {
      const id = randomUUID()
      const saved = await insertVersion(pool, { documentId: id, kind: 'auto', state: stateWith('x'), capturedAt: new Date() })
      expect(saved.createdBy).toBeNull()
      expect(saved.label).toBeNull()
    })

    it('lists newest content first, without the saved bytes', async () => {
      const id = randomUUID()
      await insertVersion(pool, { documentId: id, kind: 'auto', state: stateWith('a'), capturedAt: at('2026-12-03T09:00:00Z') })
      await insertVersion(pool, { documentId: id, kind: 'named', label: 'Newest', state: stateWith('c'), capturedAt: at('2026-12-03T11:00:00Z'), createdBy: { id: 'u', name: 'U' } })
      await insertVersion(pool, { documentId: id, kind: 'auto', state: stateWith('b'), capturedAt: at('2026-12-03T10:00:00Z') })

      const list = await listVersions(pool, id, 10)

      expect(list.map((v) => v.capturedAt.toISOString())).toEqual(['2026-12-03T11:00:00.000Z', '2026-12-03T10:00:00.000Z', '2026-12-03T09:00:00.000Z'])
      expect(JSON.stringify(list)).not.toContain('state')
    })

    it('honours the limit', async () => {
      const id = randomUUID()
      for (let n = 0; n < 5; n += 1) await insertVersion(pool, { documentId: id, kind: 'auto', state: stateWith(`v${n}`), capturedAt: new Date(Date.now() + n) })
      expect(await listVersions(pool, id, 3)).toHaveLength(3)
    })

    it('keeps documents’ histories apart: a version id from one document opens nothing in another', async () => {
      const mine = randomUUID()
      const theirs = randomUUID()
      const secret = await insertVersion(pool, { documentId: theirs, kind: 'named', label: 'Secret', state: stateWith('theirs'), capturedAt: new Date(), createdBy: { id: 'u', name: 'U' } })

      expect(await getVersion(pool, mine, secret.id)).toBeNull()
      expect(await deleteVersion(pool, mine, secret.id)).toBe(false)
      expect(await listVersions(pool, mine, 10)).toEqual([])
      expect(await getVersion(pool, theirs, secret.id)).not.toBeNull() // and it was not deleted by the attempt
    })

    it('deletes a version', async () => {
      const id = randomUUID()
      const saved = await insertVersion(pool, { documentId: id, kind: 'auto', state: stateWith('x'), capturedAt: new Date() })
      expect(await deleteVersion(pool, id, saved.id)).toBe(true)
      expect(await getVersion(pool, id, saved.id)).toBeNull()
      expect(await deleteVersion(pool, id, saved.id)).toBe(false)
    })

    it('refuses a malformed document id before touching the database', async () => {
      await expect(listVersions(pool, "x'; DROP TABLE document_versions; --", 10)).rejects.toThrow()
      await expect(getVersion(pool, 'not-a-uuid', randomUUID())).rejects.toThrow()
    })

    it('refuses a named version with no label, and a label that is too long (the database enforces it too)', async () => {
      const id = randomUUID()
      await expect(
        pool.query("INSERT INTO document_versions (document_id, kind, state, state_hash, bytes, captured_at) VALUES ($1, 'named', '\\x00', '\\x00', 1, now())", [id]),
      ).rejects.toThrow()
      await expect(
        insertVersion(pool, { documentId: id, kind: 'named', label: 'x'.repeat(101), state: stateWith('x'), capturedAt: new Date() }),
      ).rejects.toThrow()
    })

    it('counts and prunes one kind without touching the others', async () => {
      const id = randomUUID()
      for (let n = 0; n < 6; n += 1) await insertVersion(pool, { documentId: id, kind: 'auto', state: stateWith(`a${n}`), capturedAt: new Date(Date.UTC(2026, 11, 3, 10, n)) })
      await insertVersion(pool, { documentId: id, kind: 'named', label: 'Keep me', state: stateWith('n'), capturedAt: new Date(Date.UTC(2026, 11, 3, 9, 0)), createdBy: { id: 'u', name: 'U' } })

      await pruneVersions(pool, id, 'auto', 2)

      const kept = await listVersions(pool, id, 20)
      expect(kept.filter((v) => v.kind === 'auto').map((v) => v.capturedAt.getUTCMinutes())).toEqual([5, 4]) // the newest two
      expect(await countVersions(pool, id, 'named')).toBe(1) // untouched, though it is the oldest of all
    })
  })

  describe('automatic versions, kept by the save that replaces a state', () => {
    let store: DocumentStore
    let logger: Logger
    const errors = vi.fn()

    beforeAll(() => {
      logger = { ...silent, error: errors }
      store = createDocumentStore(pool, { autoIntervalMs: 10 * 60_000, autoMax: 3, logger })
    })

    it('does nothing for a document that is brand new, however many times it is saved', async () => {
      const id = randomUUID()
      await store.save(id, stateWith('a'))
      await store.save(id, stateWith('ab'))
      await store.save(id, stateWith('abc'))

      expect(await autos(id)).toEqual([])
    })

    it('keeps the state a save REPLACES, once the document is older than the interval, and stamps it with when that content was current', async () => {
      const id = randomUUID()
      await store.save(id, stateWith('the good version'))
      await ageBy(id, 30 * 60_000)

      await store.save(id, stateWith('the good version, then someone deleted everything'))

      const [auto, ...rest] = await autos(id)
      expect(rest).toEqual([])
      const kept = await getVersion(pool, id, auto!.id)
      expect(textOf(kept!.state)).toBe('the good version') // the state BEFORE the destructive save, not after
      expect(auto!.kind).toBe('auto')
      expect(auto!.createdBy).toBeNull()
      // stamped with when it was current (30 minutes ago), not when it was inserted
      expect(Date.now() - auto!.capturedAt.getTime()).toBeGreaterThan(29 * 60_000)
    })

    it('does not keep another until the interval has passed again, however often it saves', async () => {
      const id = randomUUID()
      await store.save(id, stateWith('v1'))
      await ageBy(id, 30 * 60_000)
      await store.save(id, stateWith('v2')) // keeps v1
      for (let n = 3; n < 12; n += 1) await store.save(id, stateWith(`v${n}`))

      expect(await autos(id)).toHaveLength(1)

      await ageBy(id, 11 * 60_000)
      await store.save(id, stateWith('v12'))

      expect(await autos(id)).toHaveLength(2)
    })

    it('does not keep a state that is already in the history', async () => {
      const id = randomUUID()
      const state = stateWith('same bytes')
      await store.save(id, state)
      await insertVersion(pool, { documentId: id, kind: 'named', label: 'Already saved', state, capturedAt: new Date(), createdBy: { id: 'u', name: 'U' } })
      await ageBy(id, 30 * 60_000)

      await store.save(id, stateWith('same bytes, changed'))

      expect(await autos(id)).toEqual([])
    })

    it('counts a named version as recent history, so it holds off the next automatic one', async () => {
      const id = randomUUID()
      await store.save(id, stateWith('a'))
      await ageBy(id, 30 * 60_000)
      await insertVersion(pool, { documentId: id, kind: 'named', label: 'Just now', state: stateWith('zzz'), capturedAt: new Date(), createdBy: { id: 'u', name: 'U' } })

      await store.save(id, stateWith('ab'))

      expect(await autos(id)).toEqual([])
    })

    it('keeps only the newest few automatic versions', async () => {
      const id = randomUUID()
      const edit = liveDocument()
      await store.save(id, edit('v0'))
      for (let n = 1; n <= 6; n += 1) {
        await ageBy(id, 30 * 60_000)
        await store.save(id, edit(`v${n}`))
      }

      const kept = await autos(id)
      expect(kept).toHaveLength(3) // autoMax
      const texts = []
      for (const version of kept) texts.push(textOf((await getVersion(pool, id, version.id))!.state))
      expect(texts).toEqual(['v5', 'v4', 'v3']) // newest first; v6 is the live state, v5 is what the last save replaced
    })

    it('is switched off by an interval of zero', async () => {
      const off = createDocumentStore(pool, { autoIntervalMs: 0, autoMax: 3, logger })
      const id = randomUUID()
      await off.save(id, stateWith('a'))
      await ageBy(id, 30 * 60_000)
      await off.save(id, stateWith('ab'))

      expect(await autos(id)).toEqual([])
    })

    it('is off for a store built without versioning (the legacy import)', async () => {
      const plain = createDocumentStore(pool)
      const id = randomUUID()
      await plain.save(id, stateWith('a'))
      await ageBy(id, 30 * 60_000)
      await plain.save(id, stateWith('ab'))

      expect(await autos(id)).toEqual([])
    })

    it('never changes what is saved: the stored state is the same with and without versioning', async () => {
      const withVersions = randomUUID()
      const without = randomUUID()
      const plain = createDocumentStore(pool)
      const editA = liveDocument()
      const editB = liveDocument()
      for (const [target, edit, target_store] of [[withVersions, editA, store], [without, editB, plain]] as const) {
        await target_store.save(target, edit('hello'))
        await ageBy(target, 30 * 60_000)
        await target_store.save(target, edit('hello world'))
      }

      expect(textOf((await store.load(withVersions))!)).toBe('hello world')
      expect(textOf((await plain.load(without))!)).toBe('hello world')
    })

    it('SAVES ANYWAY when keeping the version fails, and says so', async () => {
      errors.mockClear()
      const id = randomUUID()
      await store.save(id, stateWith('the original'))
      await ageBy(id, 30 * 60_000)
      // Make only THIS document's version insert fail. The test database is shared with test files
      // running at the same moment, so the trigger must not touch anyone else's rows (an earlier version of
      // this test failed every insert and broke other files at random). Names are unique for the same reason.
      const suffix = id.replaceAll('-', '')
      await pool.query(`
        CREATE FUNCTION fail_version_insert_${suffix}() RETURNS trigger AS $$
        BEGIN RAISE EXCEPTION 'disk full (simulated)'; END $$ LANGUAGE plpgsql`)
      await pool.query(
        `CREATE TRIGGER fail_versions_${suffix} BEFORE INSERT ON document_versions
           FOR EACH ROW WHEN (NEW.document_id = '${id}') EXECUTE FUNCTION fail_version_insert_${suffix}()`,
      )
      try {
        await store.save(id, stateWith('the original, edited'))
      } finally {
        await pool.query(`DROP TRIGGER fail_versions_${suffix} ON document_versions`)
        await pool.query(`DROP FUNCTION fail_version_insert_${suffix}()`)
      }

      const loaded = await store.load(id)
      expect(textOf(loaded!)).toContain('edited') // the save happened
      expect(await autos(id)).toEqual([]) // and no half-written version was left behind
      expect(errors).toHaveBeenCalledTimes(1)
      expect(String((errors.mock.calls[0]?.[0] as { err: Error }).err.message)).toContain('disk full')
    })

    it('serialises concurrent saves: two at once keep at most one version', async () => {
      const id = randomUUID()
      await store.save(id, stateWith('base'))
      await ageBy(id, 30 * 60_000)

      await Promise.all([store.save(id, stateWith('base one')), store.save(id, stateWith('base two')), store.save(id, stateWith('base three'))])

      expect((await autos(id)).length).toBeLessThanOrEqual(1)
    })
  })

  it('hashes by content', () => {
    expect(hashState(stateWith('a')).equals(hashState(stateWith('a')))).toBe(false) // Yjs client ids differ, so the bytes do
    const state = stateWith('a')
    expect(hashState(state).equals(hashState(new Uint8Array(state)))).toBe(true)
  })
})
