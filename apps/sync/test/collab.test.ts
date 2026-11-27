import { randomUUID } from 'node:crypto'

import { COLLAB_FIELD, createEmptyDoc } from '@collab/editor-schema'
import { TiptapTransformer } from '@hocuspocus/transformer'
import * as Y from 'yjs'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DocumentStore } from '../src/db/document-store.js'
import { startTestApp, type TestApp } from './helpers/app.js'
import { connectClient, waitFor, withTimeout, type TestClient } from './helpers/client.js'

const apps: TestApp[] = []
const clients: TestClient[] = []

async function start(...args: Parameters<typeof startTestApp>): Promise<TestApp> {
  const app = await startTestApp(...args)
  apps.push(app)
  return app
}

async function client(port: number, id: string, options?: Parameters<typeof connectClient>[2]): Promise<TestClient> {
  const c = connectClient(port, id, options)
  clients.push(c)
  await withTimeout(c.synced, 5000, 'client sync')
  return c
}

afterEach(async () => {
  clients.splice(0).forEach((c) => c.destroy())
  await Promise.all(apps.splice(0).map((a) => a.stop()))
})

/**
 * A thin view of the shared text. Yjs's types declare `toJSON(): string` but not `toString()`,
 * so reading the text goes through `toJSON()`.
 */
const scratch = (c: TestClient) => {
  const text = c.ydoc.getText('scratch')
  return {
    insert: (index: number, value: string) => text.insert(index, value),
    get length() {
      return text.length
    },
    toString: () => text.toJSON(),
  }
}
const storedText = async (app: TestApp, id: string): Promise<string> => {
  const state = await app.store.load(id)
  const doc = new Y.Doc()
  if (state) Y.applyUpdate(doc, state)
  return doc.getText('scratch').toJSON()
}

describe('real-time sync', () => {
  it('propagates edits between clients in both directions', async () => {
    const { port } = await start()
    const id = randomUUID()
    const a = await client(port, id)
    const b = await client(port, id)

    scratch(a).insert(0, 'hello from A')
    await waitFor(() => scratch(b).toString() === 'hello from A', { message: 'A -> B' })

    scratch(b).insert(scratch(b).length, ' and B')
    await waitFor(() => scratch(a).toString() === 'hello from A and B', { message: 'B -> A' })
  })

  it('merges edits made at the same moment instead of overwriting one of them', async () => {
    const { port } = await start()
    const id = randomUUID()
    const a = await client(port, id)
    const b = await client(port, id)

    // Both type before either update can arrive: the exact case that used to lose data.
    scratch(a).insert(0, 'ALICE ')
    scratch(b).insert(0, 'BOB ')

    await waitFor(() => scratch(a).toString().length === 10 && scratch(a).toString() === scratch(b).toString(), {
      message: 'both clients converge',
    })
    expect(scratch(a).toString()).toContain('ALICE')
    expect(scratch(a).toString()).toContain('BOB')
  })

  it('keeps documents isolated from each other', async () => {
    const { port } = await start()
    const a = await client(port, randomUUID())
    const b = await client(port, randomUUID())

    scratch(a).insert(0, 'only in A')
    await waitFor(() => scratch(a).toString() === 'only in A')
    await new Promise((resolve) => setTimeout(resolve, 150))

    expect(scratch(b).toString()).toBe('')
  })

  it('gives a late joiner the whole current document', async () => {
    const { port } = await start()
    const id = randomUUID()
    const early = await client(port, id)
    scratch(early).insert(0, 'written before the late joiner arrived')

    const late = await client(port, id)

    await waitFor(() => scratch(late).toString() === 'written before the late joiner arrived')
  })

  it('lets a client edit while offline and merges its work in when it reconnects', async () => {
    const { port } = await start()
    const id = randomUUID()
    const online = await client(port, id)
    // provider.disconnect()/connect() only work for a provider that manages its own socket, so
    // this client opts out of the fast-reconnect (custom socket) default.
    const offline = await client(port, id, { fastReconnect: false })
    scratch(online).insert(0, 'base. ')
    await waitFor(() => scratch(offline).toString() === 'base. ')

    offline.provider.disconnect() // the network drops
    scratch(offline).insert(scratch(offline).length, 'typed offline. ')
    scratch(online).insert(scratch(online).length, 'typed online. ')
    await waitFor(() => scratch(online).toString() === 'base. typed online. ')
    await new Promise((resolve) => setTimeout(resolve, 200))

    // While partitioned, neither side has seen the other's edit.
    expect(scratch(online).toString()).not.toContain('typed offline')
    expect(scratch(offline).toString()).not.toContain('typed online')

    await offline.provider.connect() // the network returns

    await waitFor(
      () => scratch(online).toString() === scratch(offline).toString() && scratch(online).toString().length === 'base. typed online. typed offline. '.length,
      { message: 'both edits to be merged' },
    )
    expect(scratch(online).toString()).toContain('typed offline')
    expect(scratch(online).toString()).toContain('typed online')
  })
})

describe('new documents', () => {
  const json = (c: TestClient): unknown => TiptapTransformer.fromYdoc(c.ydoc, COLLAB_FIELD)

  it('are seeded by the server with exactly one empty paragraph', async () => {
    const { port } = await start()

    const c = await client(port, randomUUID())

    expect(json(c)).toEqual(createEmptyDoc())
  })

  it('still contain exactly one paragraph when several clients open them at the same moment', async () => {
    const { port } = await start()
    const id = randomUUID()

    // If clients created the first paragraph themselves, each of these would add one.
    const opened = await Promise.all(Array.from({ length: 5 }, () => client(port, id)))
    await new Promise((resolve) => setTimeout(resolve, 200))

    for (const c of opened) {
      expect(c.ydoc.getXmlFragment(COLLAB_FIELD).length).toBe(1)
    }
  })
})

describe('persistence', () => {
  it('saves edits to the database shortly after they happen', async () => {
    const app = await start()
    const id = randomUUID()
    const c = await client(app.port, id)

    scratch(c).insert(0, 'persist me')

    await waitFor(async () => (await storedText(app, id)) === 'persist me', {
      message: 'the edit to reach the database',
    })
  })

  it('survives a full server restart: a reload shows the same document', async () => {
    const id = randomUUID()
    const first = await start()
    const writer = await client(first.port, id)
    scratch(writer).insert(0, 'still here after a restart')
    await waitFor(async () => (await storedText(first, id)) === 'still here after a restart')
    writer.destroy()
    await first.stop()

    const second = await start() // a brand-new process-like instance, same database
    const reader = await client(second.port, id)

    await waitFor(() => scratch(reader).toString() === 'still here after a restart', {
      message: 'content to load from the database',
    })
  })

  it('flushes pending changes on shutdown instead of waiting for the save timer', async () => {
    // A very long debounce proves the save below came from the shutdown flush, not the timer.
    const app = await start({ SYNC_STORE_DEBOUNCE_MS: '60000', SYNC_STORE_MAX_DEBOUNCE_MS: '60000' })
    const id = randomUUID()
    const writer = await client(app.port, id)
    scratch(writer).insert(0, 'flushed on shutdown')
    const observer = await client(app.port, id)
    await waitFor(() => scratch(observer).toString() === 'flushed on shutdown', {
      message: 'the server to receive the edit',
    })
    expect(await app.store.load(id)).toBeNull() // nothing saved yet: the timer has not fired

    await app.app.shutdown('test')

    expect(await storedText(app, id)).toBe('flushed on shutdown')
  })

  it('loses nothing when the database fails: the document stays in memory and is saved later', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let failing = true
    let failures = 0
    const flaky = (real: DocumentStore): DocumentStore => ({
      load: (id) => real.load(id),
      save: (id, state) => {
        if (failing) {
          failures += 1
          return Promise.reject(new Error('database unavailable'))
        }
        return real.save(id, state)
      },
    })
    const app = await start({}, { wrapStore: flaky })
    const id = randomUUID()
    const c = await client(app.port, id)

    scratch(c).insert(0, 'written during the outage ')
    await waitFor(() => failures > 0, { message: 'a save attempt to fail' })
    expect(await app.store.load(id)).toBeNull()

    failing = false // the database comes back
    scratch(c).insert(scratch(c).length, 'and after it')

    await waitFor(async () => (await storedText(app, id)) === 'written during the outage and after it', {
      message: 'the full document, including the outage-era edit, to be saved',
    })
    consoleError.mockRestore()
  })
})
