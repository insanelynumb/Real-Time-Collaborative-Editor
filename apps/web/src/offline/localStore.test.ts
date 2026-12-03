import { IndexeddbPersistence } from 'y-indexeddb'
import * as Y from 'yjs'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DocumentSummary, User } from '../api/schemas.ts'
import {
  cacheDocument,
  cacheMe,
  finishPendingWipe,
  forgetDocument,
  listCachedDocuments,
  localDatabaseName,
  noteLocalCopy,
  purgeOtherUsers,
  readCachedDocument,
  readCachedMe,
  WIPE_KEY,
  wipeAllLocalData,
} from './localStore.ts'

const ALICE: User = { id: '11111111-1111-4111-8111-111111111111', email: 'alice@example.com', display_name: 'Alice' }
const BOB: User = { id: '22222222-2222-4222-8222-222222222222', email: 'bob@example.com', display_name: 'Bob' }
const DOC_A = '92238aaf-14af-4afd-b598-b6fba615ae83'
const DOC_B = 'a3f1c2d4-5e6f-4a1b-9c8d-0e1f2a3b4c5d'

const summary = (id: string, overrides: Partial<DocumentSummary> = {}): DocumentSummary => ({
  id,
  title: `Doc ${id.slice(0, 4)}`,
  role: 'editor',
  link_access: 'none',
  owner_name: 'Alice',
  created_at: '2026-12-01T10:00:00Z',
  updated_at: '2026-12-01T10:00:00Z',
  ...overrides,
})

const open: IndexeddbPersistence[] = []
afterEach(async () => {
  await Promise.all(open.splice(0).map((persistence) => persistence.destroy()))
  vi.restoreAllMocks()
})

/** A real local copy, written by the same library the app uses. Left OPEN if `keepOpen` (like a tab showing it). */
async function makeLocalCopy(user: User, documentId: string, text: string, keepOpen = false) {
  const ydoc = new Y.Doc()
  ydoc.getText('t').insert(0, text)
  const persistence = new IndexeddbPersistence(localDatabaseName(user.id, documentId), ydoc)
  await persistence.whenSynced
  noteLocalCopy(user.id, documentId)
  if (keepOpen) open.push(persistence)
  else await persistence.destroy()
  return persistence
}

const databaseNames = async () => (await indexedDB.databases()).map((database) => database.name).sort()

/** Does a local copy for this user and document still hold `text`? (Opens it again, as the app would.) */
async function localText(user: User, documentId: string): Promise<string> {
  const ydoc = new Y.Doc()
  const persistence = new IndexeddbPersistence(localDatabaseName(user.id, documentId), ydoc)
  await persistence.whenSynced
  const text = ydoc.getText('t').toJSON()
  await persistence.destroy()
  return text
}

describe('who is signed in', () => {
  it('is remembered and read back', () => {
    cacheMe(ALICE)
    expect(readCachedMe()).toEqual(ALICE)
  })

  it('is nothing at all until someone has signed in', () => {
    expect(readCachedMe()).toBeNull()
  })

  it.each([
    ['not JSON', 'not json'],
    ['the wrong shape', JSON.stringify({ id: 5 })],
    ['an array', JSON.stringify([ALICE])],
  ])('is ignored when the stored record is %s', (_label, raw) => {
    window.localStorage.setItem('collab:v1:me', raw)
    expect(readCachedMe()).toBeNull()
  })
})

describe('a document’s title and role', () => {
  it('is remembered per person', () => {
    cacheDocument(ALICE.id, summary(DOC_A, { title: 'Plan' }))

    expect(readCachedDocument(ALICE.id, DOC_A)?.title).toBe('Plan')
    expect(readCachedDocument(BOB.id, DOC_A)).toBeNull() // another person's cache is not theirs
  })

  it('is refused when the record belongs to a different document (hand-edited storage)', () => {
    window.localStorage.setItem(`collab:v1:doc-meta:${ALICE.id}:${DOC_A}`, JSON.stringify(summary(DOC_B)))
    expect(readCachedDocument(ALICE.id, DOC_A)).toBeNull()
  })

  it('lists a person’s documents, most recently changed first, and nobody else’s', () => {
    cacheDocument(ALICE.id, summary(DOC_A, { updated_at: '2026-12-01T10:00:00Z' }))
    cacheDocument(ALICE.id, summary(DOC_B, { updated_at: '2026-12-02T10:00:00Z' }))
    cacheDocument(BOB.id, summary('b0b0b0b0-b0b0-40b0-80b0-b0b0b0b0b0b0'))

    expect(listCachedDocuments(ALICE.id).map((document) => document.id)).toEqual([DOC_B, DOC_A])
  })

  it('does not throw when the browser will not store it (full or blocked)', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })

    expect(() => cacheMe(ALICE)).not.toThrow()
    expect(() => cacheDocument(ALICE.id, summary(DOC_A))).not.toThrow()
    expect(readCachedMe()).toBeNull()
  })

  it('survives a damaged index', () => {
    window.localStorage.setItem('collab:v1:index', '{not json')
    expect(listCachedDocuments(ALICE.id)).toEqual([])
  })
})

describe('forgetting one document (access lost)', () => {
  it('erases that copy and its record, and only that', async () => {
    await makeLocalCopy(ALICE, DOC_A, 'secret plan')
    await makeLocalCopy(ALICE, DOC_B, 'other doc')
    cacheDocument(ALICE.id, summary(DOC_A))
    cacheDocument(ALICE.id, summary(DOC_B))

    await forgetDocument(ALICE.id, DOC_A)

    expect(readCachedDocument(ALICE.id, DOC_A)).toBeNull()
    expect(await databaseNames()).toEqual([localDatabaseName(ALICE.id, DOC_B)])
    expect(await localText(ALICE, DOC_B)).toBe('other doc')
    expect(listCachedDocuments(ALICE.id).map((document) => document.id)).toEqual([DOC_B])
  })
})

describe('signing out', () => {
  it('erases every local copy, every record, and who was signed in', async () => {
    cacheMe(ALICE)
    await makeLocalCopy(ALICE, DOC_A, 'one')
    await makeLocalCopy(BOB, DOC_B, 'two')
    cacheDocument(ALICE.id, summary(DOC_A))
    cacheDocument(BOB.id, summary(DOC_B))

    await wipeAllLocalData()

    expect(await databaseNames()).toEqual([])
    expect(readCachedMe()).toBeNull()
    expect(listCachedDocuments(ALICE.id)).toEqual([])
    expect(listCachedDocuments(BOB.id)).toEqual([])
    expect(window.localStorage.getItem(WIPE_KEY)).toBeNull()
    expect(Object.keys(window.localStorage).filter((key) => key.startsWith('collab:'))).toEqual([])
  })

  it('finds copies even if the index of copies was lost', async () => {
    await makeLocalCopy(ALICE, DOC_A, 'orphan')
    window.localStorage.removeItem('collab:v1:index')

    await wipeAllLocalData()

    expect(await databaseNames()).toEqual([])
  })

  it('does not touch databases that are not ours', async () => {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open('someone-elses-database')
      request.onsuccess = () => {
        request.result.close()
        resolve()
      }
      request.onerror = () => reject(new Error('could not create the other database'))
    })
    await makeLocalCopy(ALICE, DOC_A, 'ours')

    await wipeAllLocalData()

    expect(await databaseNames()).toEqual(['someone-elses-database'])
  })

  it('erases the identity and records at once, and keeps a durable note until the databases are really gone', async () => {
    cacheMe(ALICE)
    cacheDocument(ALICE.id, summary(DOC_A))
    await makeLocalCopy(ALICE, DOC_A, 'still open in another tab')
    // A connection that ignores "someone wants to delete this database" blocks the delete until it closes.
    // (y-indexeddb itself closes on that signal, so it never blocks; anything else could.)
    const stubborn = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(localDatabaseName(ALICE.id, DOC_A))
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(new Error('could not open'))
    })

    let finished = false
    const wiping = wipeAllLocalData().then(() => (finished = true))
    await new Promise((resolve) => setTimeout(resolve, 50))

    // The part that does not wait is already done, and the interruption marker is in place.
    expect(readCachedMe()).toBeNull()
    expect(readCachedDocument(ALICE.id, DOC_A)).toBeNull()
    expect(window.localStorage.getItem(WIPE_KEY)).not.toBeNull()
    expect(finished).toBe(false)

    stubborn.close() // the other tab lets go
    await wiping
    expect(await databaseNames()).toEqual([])
    expect(window.localStorage.getItem(WIPE_KEY)).toBeNull()
  })

  it('does not wait for a tab that is showing the document: its connection closes itself', async () => {
    await makeLocalCopy(ALICE, DOC_A, 'open in a tab', true)

    await wipeAllLocalData() // would hang here if y-indexeddb held the database open

    expect(await databaseNames()).toEqual([])
  })

  it('is finished at the next start if the browser closed in the middle', async () => {
    await makeLocalCopy(ALICE, DOC_A, 'left behind')
    window.localStorage.setItem(WIPE_KEY, '1') // what an interrupted wipe leaves

    await finishPendingWipe()

    expect(await databaseNames()).toEqual([])
    expect(window.localStorage.getItem(WIPE_KEY)).toBeNull()
  })

  it('leaves everything alone at start when no erase was pending', async () => {
    await makeLocalCopy(ALICE, DOC_A, 'keep me')

    await finishPendingWipe()

    expect(await localText(ALICE, DOC_A)).toBe('keep me')
  })
})

describe('signing in as someone else', () => {
  it('erases what the previous person left, and keeps the new person’s own copies', async () => {
    await makeLocalCopy(ALICE, DOC_A, 'alice’s')
    await makeLocalCopy(BOB, DOC_B, 'bob’s')
    cacheDocument(ALICE.id, summary(DOC_A))
    cacheDocument(BOB.id, summary(DOC_B))

    await purgeOtherUsers(BOB.id)

    expect(await databaseNames()).toEqual([localDatabaseName(BOB.id, DOC_B)])
    expect(readCachedDocument(ALICE.id, DOC_A)).toBeNull()
    expect(readCachedDocument(BOB.id, DOC_B)).not.toBeNull()
    expect(await localText(BOB, DOC_B)).toBe('bob’s')
  })
})
