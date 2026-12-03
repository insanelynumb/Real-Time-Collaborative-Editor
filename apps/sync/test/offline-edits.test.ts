import { randomUUID } from 'node:crypto'

import * as Y from 'yjs'
import { afterEach, describe, expect, it } from 'vitest'

import { startTestApp, type TestApp } from './helpers/app.js'
import { connectClient, waitFor, type TestClient } from './helpers/client.js'

/**
 * EDITS SAVED ON THE DEVICE, REPLAYED TO THE SERVER.
 *
 * The web app keeps a copy of each document in the browser (y-indexeddb). Edits made while offline
 * are stored there, and when the document is opened again they are applied to the Y.Doc by that
 * storage layer, not by the editor. The provider then sends them like any other change.
 *
 * Two things the web UI relies on, pinned here against a real server:
 *   1. An EDITOR's replayed edits reach the server, and the provider's "unsynced" counter returns to 0,
 *      so the status bar can say "All changes synced" (not "Syncing…" forever).
 *   2. A READ-ONLY client's replayed edits (a person demoted while they were offline) are refused by the
 *      server, and the counter STAYS above 0. That is the signal the page uses to tell the person that
 *      changes made on this device could not be saved, instead of letting them believe they were.
 */

let running: TestApp | undefined
const clients: TestClient[] = []

afterEach(async () => {
  for (const client of clients.splice(0)) client.destroy()
  await running?.stop()
  running = undefined
})

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Connect with `role`, with an edit "restored from the device" applied before or after the first sync. */
async function replay(role: 'editor' | 'viewer', when: 'before-connecting' | 'after-first-sync') {
  running = await startTestApp()
  const documentId = randomUUID()

  const seed = connectClient(running.port, documentId)
  clients.push(seed)
  await seed.synced
  seed.ydoc.getMap('m').set('on-the-server', 1)
  await waitFor(async () => (await running!.store.load(documentId)) !== null, { message: 'the first save' })

  const offline = new Y.Doc()
  offline.getMap('m').set('made-offline', 2)
  const savedUpdate = Y.encodeStateAsUpdate(offline)
  const fromTheDevice = { source: 'device-storage' } // not the provider, like y-indexeddb's origin

  const ydoc = new Y.Doc()
  const client = connectClient(running.port, documentId, { ydoc, role, flushDelay: 100 })
  clients.push(client)
  if (when === 'before-connecting') Y.applyUpdate(ydoc, savedUpdate, fromTheDevice)
  await client.synced
  if (when === 'after-first-sync') Y.applyUpdate(ydoc, savedUpdate, fromTheDevice)
  await sleep(600)

  const stored = new Y.Doc()
  const bytes = await running.store.load(documentId)
  if (bytes) Y.applyUpdate(stored, bytes)
  return { client, serverHasTheEdit: stored.getMap('m').get('made-offline') === 2 }
}

describe('edits restored from the device', () => {
  it.each(['before-connecting', 'after-first-sync'] as const)(
    'reach the server from an editor, and leave nothing "unsynced" (%s)',
    async (when) => {
      const { client, serverHasTheEdit } = await replay('editor', when)

      expect(serverHasTheEdit).toBe(true)
      expect(client.provider.unsyncedChanges).toBe(0)
    },
  )

  it.each(['before-connecting', 'after-first-sync'] as const)(
    'are refused for a read-only client, and stay counted as unsynced so the page can say so (%s)',
    async (when) => {
      const { client, serverHasTheEdit } = await replay('viewer', when)

      expect(serverHasTheEdit).toBe(false)
      expect(client.provider.unsyncedChanges).toBeGreaterThan(0)
    },
  )
})
