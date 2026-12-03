import * as Y from 'yjs'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { openLocalCopy, type LocalCopyState } from './persistence.ts'

/**
 * How openLocalCopy copes when storage fails. y-indexeddb is replaced by a stand-in whose database
 * promise can be made to reject or hang, because the real library leaves an internal promise
 * unhandled whenever opening fails (harmless in a browser, fatal to a test run).
 */
const stand: {
  mode: 'reject' | 'hang' | 'throw'
  releaseSync: (() => void) | undefined
  destroyed: number
} = vi.hoisted(() => ({ mode: 'reject', releaseSync: undefined, destroyed: 0 }))

vi.mock('y-indexeddb', () => ({
  IndexeddbPersistence: class {
    db: unknown = null
    _db: Promise<unknown>
    whenSynced: Promise<unknown>
    constructor() {
      if (stand.mode === 'throw') throw new DOMException('denied', 'SecurityError')
      this._db = stand.mode === 'reject' ? Promise.reject(new Error('blocked')) : new Promise(() => undefined)
      this.whenSynced = new Promise((resolve) => {
        stand.releaseSync = () => resolve(this)
      })
    }
    destroy() {
      stand.destroyed += 1
      return Promise.resolve()
    }
  },
}))

afterEach(() => {
  stand.destroyed = 0
  stand.releaseSync = undefined
})

function open(options: { openTimeoutMs?: number } = {}) {
  const states: LocalCopyState[] = []
  const copy = openLocalCopy({
    userId: '11111111-1111-4111-8111-111111111111',
    documentId: '92238aaf-14af-4afd-b598-b6fba615ae83',
    ydoc: new Y.Doc(),
    onState: (state) => states.push(state),
    ...options,
  })
  return { copy, states }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('openLocalCopy when storage fails', () => {
  it('is unavailable if opening the database fails (blocked, quota, private mode), and stops using it', async () => {
    stand.mode = 'reject'
    const { states } = open()

    await pause(10)

    expect(states).toEqual(['unavailable'])
    expect(stand.destroyed).toBe(1)
  })

  it('is unavailable if opening never finishes, and is never "active" later, even if it finally does', async () => {
    stand.mode = 'hang'
    const { states } = open({ openTimeoutMs: 20 })

    await pause(50)
    expect(states).toEqual(['unavailable'])
    expect(stand.destroyed).toBe(1)

    stand.releaseSync?.() // the database finally answers, far too late
    await pause(10)
    expect(states).toEqual(['unavailable'])
  })

  it('is unavailable, and does not throw, if the browser refuses outright', async () => {
    stand.mode = 'throw'

    const { states } = open()
    await pause(10)

    expect(states).toEqual(['unavailable'])
  })

  it('stays quiet after being destroyed', async () => {
    stand.mode = 'hang'
    const { copy, states } = open({ openTimeoutMs: 20 })

    await copy.destroy()
    await pause(50)

    expect(states).toEqual([])
  })
})
