import { IndexeddbPersistence } from 'y-indexeddb'
import * as Y from 'yjs'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { localDatabaseName, WIPE_KEY } from './localStore.ts'
import { openLocalCopy, type LocalCopy, type LocalCopyState } from './persistence.ts'

const USER = '11111111-1111-4111-8111-111111111111'
const DOC = '92238aaf-14af-4afd-b598-b6fba615ae83'

const copies: LocalCopy[] = []
afterEach(async () => {
  await Promise.all(copies.splice(0).map((copy) => copy.destroy()))
  vi.restoreAllMocks()
})

function open(ydoc = new Y.Doc(), options: { openTimeoutMs?: number } = {}) {
  const states: LocalCopyState[] = []
  const copy = openLocalCopy({ userId: USER, documentId: DOC, ydoc, onState: (state) => states.push(state), ...options })
  copies.push(copy)
  return { ydoc, copy, states }
}

const until = async (predicate: () => boolean, message: string) => {
  const deadline = Date.now() + 3_000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${message}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** What is stored for the document, read back through a fresh Y.Doc exactly as the next visit would. */
async function storedText(): Promise<string> {
  const ydoc = new Y.Doc()
  const reader = new IndexeddbPersistence(localDatabaseName(USER, DOC), ydoc)
  await reader.whenSynced
  const text = ydoc.getText('t').toJSON()
  await reader.destroy()
  return text
}

describe('a document’s copy on this device', () => {
  it('becomes active and brings back what was saved last time', async () => {
    const first = open()
    await until(() => first.states.includes('active'), 'the first copy to open')
    first.ydoc.getText('t').insert(0, 'written last visit')
    await new Promise((resolve) => setTimeout(resolve, 30))
    await first.copy.destroy()

    const second = open()
    await until(() => second.states.includes('active'), 'the second copy to open')

    expect(second.ydoc.getText('t').toJSON()).toBe('written last visit')
  })

  it('saves every change made after it opened', async () => {
    const { ydoc, copy, states } = open()
    await until(() => states.includes('active'), 'the copy to open')

    ydoc.getText('t').insert(0, 'a')
    ydoc.getText('t').insert(1, 'b')
    await new Promise((resolve) => setTimeout(resolve, 30))
    await copy.destroy()

    expect(await storedText()).toBe('ab')
  })

  it('stops saving once destroyed', async () => {
    const { ydoc, copy, states } = open()
    await until(() => states.includes('active'), 'the copy to open')
    await copy.destroy()

    ydoc.getText('t').insert(0, 'after the copy was closed')
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(await storedText()).toBe('')
  })

  it('records that a copy exists as soon as it starts, so an erase can find it', () => {
    open()
    expect(window.localStorage.getItem('collab:v1:index')).toContain(DOC)
  })

  it('reports being active only once', async () => {
    const { states } = open()
    await until(() => states.includes('active'), 'the copy to open')
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(states.filter((state) => state === 'active')).toHaveLength(1)
  })
})

describe('when the browser has no storage at all', () => {
  it('is unavailable if there is no IndexedDB', async () => {
    vi.stubGlobal('indexedDB', undefined)
    const { states } = open()

    await until(() => states.length > 0, 'a state')
    expect(states).toEqual(['unavailable'])
    vi.unstubAllGlobals()
  })
})

// The other ways storage can fail (opening rejects, never finishes, or throws) are covered in
// persistence.failure.test.ts, against a stand-in for y-indexeddb. The real library leaves an internal
// promise unhandled when opening fails, which is a console message in a browser but fails a test run.

describe('when the copy is erased while the tab is open', () => {
  it('says so, and edits made afterwards do not throw into the editor', async () => {
    const { ydoc, states } = open()
    await until(() => states.includes('active'), 'the copy to open')

    await new Promise<void>((resolve) => {
      const request = indexedDB.deleteDatabase(localDatabaseName(USER, DOC)) // what a sign out in another tab does
      request.onsuccess = () => resolve()
    })
    await until(() => states.includes('erased'), 'the erased state')

    // Without the guard, y-indexeddb tries to write to the closed database inside this update handler.
    expect(() => ydoc.getText('t').insert(0, 'typing on after the sign out')).not.toThrow()
    expect(ydoc.getText('t').toJSON()).toBe('typing on after the sign out')
  })

  it('lets go at once when another tab announces a wipe, so the erase does not wait for this tab', async () => {
    const { states } = open()
    await until(() => states.includes('active'), 'the copy to open')

    window.dispatchEvent(new StorageEvent('storage', { key: WIPE_KEY, newValue: '123' }))

    expect(states).toContain('erased')
  })

  it('ignores storage changes that are not a wipe announcement', async () => {
    const { states } = open()
    await until(() => states.includes('active'), 'the copy to open')

    window.dispatchEvent(new StorageEvent('storage', { key: 'something-else', newValue: '1' }))
    window.dispatchEvent(new StorageEvent('storage', { key: WIPE_KEY, newValue: null })) // a wipe FINISHING

    expect(states).not.toContain('erased')
  })
})
