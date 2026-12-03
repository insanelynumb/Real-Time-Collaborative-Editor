import { randomUUID } from 'node:crypto'

import { afterEach, describe, expect, it } from 'vitest'
import * as Y from 'yjs'

import type { DocumentStore } from '../src/db/document-store.js'
import { startTestApp, type TestApp } from './helpers/app.js'
import { connectClient, waitFor, type TestClient } from './helpers/client.js'

let running: TestApp | undefined
const clients: TestClient[] = []

afterEach(async () => {
  for (const client of clients.splice(0)) client.destroy()
  await running?.stop()
  running = undefined
})

/** A store that fails while `outage.down` is true, and counts every save it is asked to do. */
function flakyStore() {
  const outage = { down: false, attempts: 0 }
  return {
    outage,
    wrap: (real: DocumentStore): DocumentStore => ({
      load: (id) => real.load(id),
      save: async (id, state) => {
        outage.attempts += 1
        if (outage.down) throw new Error('database unavailable')
        await real.save(id, state)
      },
    }),
  }
}

/** What is actually in the database for a document. */
async function stored(documentId: string): Promise<Y.Doc | null> {
  const state = await running!.store.load(documentId)
  if (!state) return null
  const doc = new Y.Doc()
  Y.applyUpdate(doc, state)
  return doc
}

const savedProbe = async (id: string) => (await stored(id))?.getMap('probe').get('precious')

// Fast retries so the tests do not wait seconds; production defaults are 1 s growing to 30 s.
const FAST = { SYNC_SAVE_RETRY_BASE_MS: '50', SYNC_SAVE_RETRY_MAX_MS: '200' }

async function editDuringOutage(overrides: Record<string, string> = FAST) {
  const { outage, wrap } = flakyStore()
  running = await startTestApp(overrides, { wrapStore: wrap })
  const documentId = randomUUID()
  const client = connectClient(running.port, documentId)
  clients.push(client)
  await client.synced

  outage.down = true
  client.ydoc.getMap('probe').set('precious', 'an edit made while the database was down')
  await waitFor(() => outage.attempts >= 1, { message: 'the save to be attempted (and fail)' })
  return { outage, documentId, client }
}

describe('a failed save must not lose the edits', () => {
  it('survives the last client leaving before the database recovers', async () => {
    const { outage, documentId, client } = await editDuringOutage()

    // The failure already happened; now EVERYONE leaves. The edit now exists only on the server.
    client.destroy()
    await waitFor(() => running!.app.server.hocuspocus.getConnectionsCount() === 0, { message: 'everyone to leave' })
    await new Promise((resolve) => setTimeout(resolve, 300))

    outage.down = false
    await waitFor(async () => (await savedProbe(documentId)) !== undefined, {
      timeoutMs: 3_000,
      message: 'the edit to reach the database once it is back',
    })
    expect(await savedProbe(documentId)).toBe('an edit made while the database was down')
  })

  it('keeps the document in memory while it has unsaved changes, and releases it once saved', async () => {
    const { outage, documentId, client } = await editDuringOutage()
    client.destroy()
    await waitFor(() => running!.app.server.hocuspocus.getConnectionsCount() === 0, { message: 'everyone to leave' })
    await new Promise((resolve) => setTimeout(resolve, 300))

    expect(running!.app.server.hocuspocus.getDocumentsCount()).toBe(1) // not dropped: it is the only copy

    outage.down = false
    await waitFor(async () => (await savedProbe(documentId)) !== undefined, { timeoutMs: 3_000, message: 'the save' })
    await waitFor(() => running!.app.server.hocuspocus.getDocumentsCount() === 0, {
      timeoutMs: 3_000,
      message: 'the saved document to be released from memory',
    })
  })

  it('keeps retrying while the database is down, even with nobody connected and nobody typing', async () => {
    const { outage, client } = await editDuringOutage()
    client.destroy()
    const before = outage.attempts

    await waitFor(() => outage.attempts >= before + 3, { timeoutMs: 3_000, message: 'several automatic retries' })
  })

  it('stops retrying once the save succeeds', async () => {
    const { outage, documentId, client } = await editDuringOutage()
    client.destroy()
    outage.down = false
    await waitFor(async () => (await savedProbe(documentId)) !== undefined, { timeoutMs: 3_000, message: 'the save' })

    const attempts = outage.attempts
    await new Promise((resolve) => setTimeout(resolve, 500))

    expect(outage.attempts).toBe(attempts)
  })

  it('makes one last attempt at shutdown, so a deploy during an outage that has just ended loses nothing', async () => {
    // Retries are slow here, so only the shutdown attempt can save the edit.
    const { outage, documentId, client } = await editDuringOutage({
      SYNC_SAVE_RETRY_BASE_MS: '60000',
      SYNC_SAVE_RETRY_MAX_MS: '60000',
    })
    client.destroy()
    outage.down = false

    expect(await running!.app.shutdown('test')).toBe('closed')

    expect(await savedProbe(documentId)).toBe('an edit made while the database was down')
  })

  it('still shuts down promptly when the database is still down (and says so instead of hanging)', async () => {
    const { client } = await editDuringOutage()
    client.destroy()

    const started = Date.now()
    expect(await running!.app.shutdown('test')).toBe('closed')

    expect(Date.now() - started).toBeLessThan(4_000)
  })
})
