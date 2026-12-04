// @vitest-environment jsdom
/// <reference lib="dom" />
import { randomUUID } from 'node:crypto'

import { COLLAB_FIELD, createEditorExtensions } from '@collab/editor-schema'
import { Editor, getSchema, type JSONContent } from '@tiptap/core'
import Collaboration from '@tiptap/extension-collaboration'
import { prosemirrorJSONToYXmlFragment } from 'y-prosemirror'
import * as Y from 'yjs'
import { afterEach, describe, expect, inject, it } from 'vitest'

import { createPool, type Pool } from '../src/db/pool.js'
import { insertVersion, listVersions, type Queryable } from '../src/db/version-store.js'
import { createLogger } from '../src/logger.js'
import { startTestApp, type TestApp } from './helpers/app.js'
import { waitFor } from './helpers/client.js'
import {
  canonical,
  contentOf,
  docOf,
  errorCode,
  ok,
  openHistory,
  paragraph,
  seedDocument,
  serverContent,
  type HistoryClient,
} from './helpers/history.js'

/**
 * RESTORE, end to end, with REAL Tiptap editors (the browsers' @tiptap/y-tiptap binding) and the real
 * server (its y-prosemirror, writing the restored content). If those two ever disagreed about how a
 * document is stored in Yjs, a restore would corrupt it for every connected person. This is where that
 * is caught.
 */

const schema = getSchema(createEditorExtensions())

let app: TestApp | undefined
let extraPool: Pool | undefined
const histories: HistoryClient[] = []
const editors: Editor[] = []

async function open(documentId: string, options: Parameters<typeof openHistory>[2] = {}): Promise<HistoryClient> {
  const history = await openHistory(app!.port, documentId, options)
  histories.push(history)
  return history
}

/** Mounted only AFTER the first sync, exactly like the web app. */
function mount(history: HistoryClient): Editor {
  const editor = new Editor({
    extensions: [...createEditorExtensions(), Collaboration.configure({ document: history.client.ydoc })],
  })
  editors.push(editor)
  return editor
}

const shows = (editor: Editor, expected: JSONContent): boolean =>
  JSON.stringify(canonical(editor.getJSON())) === JSON.stringify(canonical(expected))

afterEach(async () => {
  editors.splice(0).forEach((e) => e.destroy())
  histories.splice(0).forEach((h) => h.client.destroy())
  await app?.stop()
  await extraPool?.end()
  app = undefined
  extraPool = undefined
})

const heading = (text: string): JSONContent => ({
  type: 'heading',
  attrs: { level: 2 },
  content: [{ type: 'text', text }],
})
const bullets = (...items: string[]): JSONContent => ({
  type: 'bulletList',
  content: items.map((text) => ({ type: 'listItem', content: [paragraph(text)] })),
})

const V1 = docOf(
  heading('Quarterly plan'),
  paragraph('bold words', [{ type: 'bold' }]),
  paragraph('red words', [{ type: 'textStyle', attrs: { color: '#ff0000' } }, { type: 'italic' }]),
  paragraph('a link', [{ type: 'link', attrs: { href: 'https://example.com/plan' } }]),
  bullets('first', 'second'),
)
const V2 = docOf(heading('Something completely different'), paragraph('rewritten from scratch'))

const idOf = (data: Record<string, unknown>, key: string): string => (data[key] as { id: string }).id

describe('restoring a version', () => {
  it('brings back the old content for EVERYONE, and keeps what it replaced as a safety version', async () => {
    app = await startTestApp()
    const id = randomUUID()
    await seedDocument(app.store, id, V1)
    const alice = await open(id, { name: 'Alice', role: 'owner' })
    const bob = await open(id, { name: 'Bob', role: 'editor' })
    const viewer = await open(id, { name: 'Vera', role: 'viewer' })
    const aliceEditor = mount(alice)
    const bobEditor = mount(bob)
    await waitFor(() => shows(aliceEditor, V1) && shows(bobEditor, V1), { message: 'both editors to show the first version' })

    const saved = idOf(ok(await alice.ask('versions.create', { label: 'Quarterly plan v1' })), 'version')

    bobEditor.commands.setContent(V2)
    await waitFor(() => shows(aliceEditor, V2) && JSON.stringify(serverContent(app!, id)) === JSON.stringify(canonical(V2)), {
      message: 'the rewrite to reach Alice and the server',
    })

    const restored = ok(await bob.ask('versions.restore', { versionId: saved }))

    await waitFor(() => shows(aliceEditor, V1) && shows(bobEditor, V1) && JSON.stringify(contentOf(viewer.client.ydoc)) === JSON.stringify(canonical(V1)), {
      message: 'everyone, including the read-only viewer, to see the restored content',
    })
    expect(JSON.stringify(serverContent(app, id))).toBe(JSON.stringify(canonical(V1)))

    // The rewrite was not lost: it is kept as a safety version, readable on its own.
    const safety = (restored.safety ?? {}) as { id: string; kind: string; author: string }
    expect(safety).toMatchObject({ kind: 'before-restore', author: 'Bob' })
    expect(ok(await alice.ask('versions.get', { versionId: safety.id })).content).toEqual(canonical(V2))

    // Everyone is told, editors are told to refresh their lists, the viewer is not told about history.
    await waitFor(() => [alice, bob, viewer].every((h) => h.notices('document.restored').length === 1))
    expect(alice.notices('document.restored')[0]).toMatchObject({ by: 'Bob' })
    await waitFor(() => alice.notices('versions.changed').length >= 2 && bob.notices('versions.changed').length >= 2)
    expect(viewer.notices('versions.changed')).toEqual([])
  })

  it('is saved to the database like any other edit', async () => {
    app = await startTestApp()
    const id = randomUUID()
    await seedDocument(app.store, id, V1)
    const alice = await open(id, { role: 'owner' })
    const editor = mount(alice)
    await waitFor(() => shows(editor, V1))
    const saved = idOf(ok(await alice.ask('versions.create', { label: 'v1' })), 'version')
    editor.commands.setContent(V2)
    await waitFor(() => JSON.stringify(serverContent(app!, id)) === JSON.stringify(canonical(V2)))

    ok(await alice.ask('versions.restore', { versionId: saved }))

    await waitFor(async () => {
      const stored = await app!.store.load(id)
      if (!stored) return false
      const doc = new Y.Doc()
      Y.applyUpdate(doc, stored)
      return JSON.stringify(contentOf(doc)) === JSON.stringify(canonical(V1))
    }, { message: 'the restored content to reach the database' })
  })

  it('lets people carry on editing afterwards, and their edits merge normally', async () => {
    app = await startTestApp()
    const id = randomUUID()
    await seedDocument(app.store, id, V1)
    const alice = await open(id, { role: 'owner' })
    const bob = await open(id, { role: 'editor' })
    const aliceEditor = mount(alice)
    const bobEditor = mount(bob)
    await waitFor(() => shows(aliceEditor, V1) && shows(bobEditor, V1))
    const saved = idOf(ok(await alice.ask('versions.create', { label: 'v1' })), 'version')
    aliceEditor.commands.setContent(V2)
    await waitFor(() => shows(bobEditor, V2))
    ok(await bob.ask('versions.restore', { versionId: saved }))
    await waitFor(() => shows(aliceEditor, V1) && shows(bobEditor, V1))

    aliceEditor.commands.insertContentAt(1, 'ALICE ')
    bobEditor.commands.insertContentAt(1, 'BOB ')

    await waitFor(
      () => JSON.stringify(aliceEditor.getJSON()) === JSON.stringify(bobEditor.getJSON()) && aliceEditor.getText().includes('ALICE') && aliceEditor.getText().includes('BOB'),
      { message: 'both post-restore edits to merge' },
    )
  })

  it('changes only what differs: an untouched paragraph keeps its identity, so cursors in it survive', async () => {
    app = await startTestApp()
    const id = randomUUID()
    const keep = paragraph('this paragraph never changes')
    const before = docOf(keep, paragraph('old tail'))
    const after = docOf(keep, paragraph('a rewritten tail that is quite different'))
    await seedDocument(app.store, id, before)
    const alice = await open(id, { role: 'owner' })
    const bob = await open(id, { role: 'editor' })
    const bobEditor = mount(bob)
    await waitFor(() => shows(bobEditor, before))
    const saved = idOf(ok(await alice.ask('versions.create', { label: 'before' })), 'version')
    prosemirrorJSONToYXmlFragment(schema, after, bob.client.ydoc.getXmlFragment(COLLAB_FIELD))
    await waitFor(() => JSON.stringify(serverContent(app!, id)) === JSON.stringify(canonical(after)))

    // A "cursor" in the paragraph that is the same in both versions.
    const fragment = bob.client.ydoc.getXmlFragment(COLLAB_FIELD)
    const text = (fragment.get(0) as Y.XmlElement).get(0) as Y.XmlText
    const cursor = Y.createRelativePositionFromTypeIndex(text, 5)

    ok(await alice.ask('versions.restore', { versionId: saved }))
    await waitFor(() => shows(bobEditor, before))

    const resolved = Y.createAbsolutePositionFromRelativePosition(cursor, bob.client.ydoc)
    expect(resolved?.type).toBe(text) // the very same text object, not a rebuilt copy
    expect(resolved?.index).toBe(5)
  })

  it('skips the safety copy when the current state is already in the history', async () => {
    app = await startTestApp()
    const id = randomUUID()
    await seedDocument(app.store, id, V1)
    const alice = await open(id, { role: 'owner' })
    const saved = idOf(ok(await alice.ask('versions.create', { label: 'now' })), 'version')

    const restored = ok(await alice.ask('versions.restore', { versionId: saved }))

    expect(restored.safety).toBeNull()
    expect((await listVersions(app.pool, id, 10)).filter((v) => v.kind === 'before-restore')).toEqual([])
  })

  it('keeps only the newest safety versions', async () => {
    app = await startTestApp()
    const id = randomUUID()
    await seedDocument(app.store, id, V1)
    const alice = await open(id, { role: 'owner' })
    const editor = mount(alice)
    await waitFor(() => shows(editor, V1))
    const saved = idOf(ok(await alice.ask('versions.create', { label: 'v1' })), 'version')

    for (let n = 0; n < 3; n += 1) {
      editor.commands.setContent(docOf(paragraph(`edit number ${n}`)))
      await waitFor(() => JSON.stringify(serverContent(app!, id)).includes(`edit number ${n}`))
      ok(await alice.ask('versions.restore', { versionId: saved }))
      await waitFor(() => shows(editor, V1))
      await new Promise((resolve) => setTimeout(resolve, 600)) // stay inside the request rate limit
    }

    const safeties = (await listVersions(app.pool, id, 50)).filter((v) => v.kind === 'before-restore')
    expect(safeties.length).toBe(3)
  })
})

describe('restoring safely', () => {
  it('refuses a version that cannot be read, and leaves the document alone', async () => {
    app = await startTestApp()
    const id = randomUUID()
    await seedDocument(app.store, id, V1)
    const alice = await open(id, { role: 'owner' })
    const editor = mount(alice)
    await waitFor(() => shows(editor, V1))
    const garbage = await insertVersion(app.pool, {
      documentId: id,
      kind: 'named',
      label: 'Damaged',
      state: new Uint8Array([1, 2, 3, 4, 5]),
      capturedAt: new Date(),
      createdBy: { id: 'u', name: 'U' },
    })
    const alien = new Y.Doc()
    alien.getXmlFragment(COLLAB_FIELD).insert(0, [new Y.XmlElement('script')])
    const wrongSchema = await insertVersion(app.pool, {
      documentId: id,
      kind: 'named',
      label: 'Not our schema',
      state: Y.encodeStateAsUpdate(alien),
      capturedAt: new Date(),
      createdBy: { id: 'u', name: 'U' },
    })

    for (const bad of [garbage, wrongSchema]) {
      expect(errorCode(await alice.ask('versions.restore', { versionId: bad.id }))).toBe('corrupt')
      expect(errorCode(await alice.ask('versions.get', { versionId: bad.id }))).toBe('corrupt')
    }

    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(shows(editor, V1)).toBe(true)
    expect((await listVersions(app.pool, id, 10)).filter((v) => v.kind === 'before-restore')).toEqual([])
  })

  it('does not lose an edit made while the safety copy was being saved: it saves the copy again', async () => {
    let racing = 0
    let afterwards: () => void = () => undefined
    extraPool = createPool({ databaseUrl: inject('databaseUrl'), dbPoolMax: 4 }, createLogger('silent'))
    const real = extraPool
    const versionDb: Queryable = {
      query: (async (text: string, values?: unknown[]) => {
        if (racing > 0 && /INSERT INTO document_versions/.test(text) && values?.[1] === 'before-restore') {
          racing -= 1
          afterwards() // someone types, in the middle of the save
        }
        return real.query(text, values)
      }),
    }
    app = await startTestApp({}, { versionDb })
    const id = randomUUID()
    await seedDocument(app.store, id, V1)
    const alice = await open(id, { role: 'owner' })
    const editor = mount(alice)
    await waitFor(() => shows(editor, V1))
    const saved = idOf(ok(await alice.ask('versions.create', { label: 'v1' })), 'version')
    editor.commands.setContent(V2)
    await waitFor(() => JSON.stringify(serverContent(app!, id)) === JSON.stringify(canonical(V2)))

    const LATE = docOf(heading('Something completely different'), paragraph('rewritten from scratch'), paragraph('TYPED DURING THE SAVE'))
    afterwards = () => {
      const live = app!.app.server.hocuspocus.documents.get(id)!
      live.transact(() => prosemirrorJSONToYXmlFragment(schema, LATE, live.getXmlFragment(COLLAB_FIELD)), { source: 'local' })
    }
    racing = 1

    const restored = ok(await alice.ask('versions.restore', { versionId: saved }))

    // The safety copy is the state AFTER the late edit, so restoring did not destroy it...
    const safety = (restored.safety ?? {}) as { id: string }
    expect(ok(await alice.ask('versions.get', { versionId: safety.id })).content).toEqual(canonical(LATE))
    // ...and the copy taken before it, which missed the edit, was removed rather than left behind.
    expect((await listVersions(app.pool, id, 10)).filter((v) => v.kind === 'before-restore')).toHaveLength(1)
    await waitFor(() => shows(editor, V1))
  })

  it('gives up with "busy", restoring nothing, if the document will not stop changing', async () => {
    let racing = Infinity
    let afterwards: () => void = () => undefined
    extraPool = createPool({ databaseUrl: inject('databaseUrl'), dbPoolMax: 4 }, createLogger('silent'))
    const real = extraPool
    const versionDb: Queryable = {
      query: (async (text: string, values?: unknown[]) => {
        if (racing > 0 && /INSERT INTO document_versions/.test(text) && values?.[1] === 'before-restore') afterwards()
        return real.query(text, values)
      }),
    }
    app = await startTestApp({}, { versionDb })
    const id = randomUUID()
    await seedDocument(app.store, id, V1)
    const alice = await open(id, { role: 'owner' })
    const editor = mount(alice)
    await waitFor(() => shows(editor, V1))
    const saved = idOf(ok(await alice.ask('versions.create', { label: 'v1' })), 'version')
    editor.commands.setContent(V2) // so the live state is not already in the history, and a safety copy is needed
    await waitFor(() => JSON.stringify(serverContent(app!, id)) === JSON.stringify(canonical(V2)))
    let counter = 0
    afterwards = () => {
      const live = app!.app.server.hocuspocus.documents.get(id)!
      counter += 1
      live.transact(() => prosemirrorJSONToYXmlFragment(schema, docOf(paragraph(`busy ${counter}`)), live.getXmlFragment(COLLAB_FIELD)), { source: 'local' })
    }

    expect(errorCode(await alice.ask('versions.restore', { versionId: saved }))).toBe('busy')

    racing = 0
    expect(JSON.stringify(serverContent(app, id))).toContain('busy 3') // not restored: the typing is still there
    expect((await listVersions(app.pool, id, 20)).filter((v) => v.kind === 'before-restore')).toEqual([]) // none left over
  })

  it('does not apply a restore for a person who has already left', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    let armed = false
    extraPool = createPool({ databaseUrl: inject('databaseUrl'), dbPoolMax: 4 }, createLogger('silent'))
    const real = extraPool
    const versionDb: Queryable = {
      query: (async (text: string, values?: unknown[]) => {
        if (armed && /INSERT INTO document_versions/.test(text) && values?.[1] === 'before-restore') await gate
        return real.query(text, values)
      }),
    }
    app = await startTestApp({}, { versionDb })
    const id = randomUUID()
    await seedDocument(app.store, id, V1)
    const leaver = await open(id, { role: 'owner' })
    const stayer = await open(id, { role: 'editor' })
    const stayerEditor = mount(stayer)
    await waitFor(() => shows(stayerEditor, V1))
    const saved = idOf(ok(await leaver.ask('versions.create', { label: 'v1' })), 'version')
    stayerEditor.commands.setContent(V2)
    await waitFor(() => JSON.stringify(serverContent(app!, id)) === JSON.stringify(canonical(V2)))

    armed = true
    leaver.client.provider.sendStateless(JSON.stringify({ type: 'versions.restore', id: 'r1', versionId: saved }))
    await new Promise((resolve) => setTimeout(resolve, 100)) // the request is now waiting inside the save
    leaver.client.destroy()
    await new Promise((resolve) => setTimeout(resolve, 100))
    release()
    await new Promise((resolve) => setTimeout(resolve, 300))

    expect(shows(stayerEditor, V2)).toBe(true) // nothing was restored on behalf of someone who left
    expect((await listVersions(app.pool, id, 10)).filter((v) => v.kind === 'before-restore')).toEqual([])
  })

  it('runs two restores at once one after the other: the result is one version, never a mixture', async () => {
    app = await startTestApp()
    const id = randomUUID()
    await seedDocument(app.store, id, V1)
    const alice = await open(id, { role: 'owner' })
    const bob = await open(id, { role: 'owner' })
    const aliceEditor = mount(alice)
    const bobEditor = mount(bob)
    await waitFor(() => shows(aliceEditor, V1) && shows(bobEditor, V1))
    const one = idOf(ok(await alice.ask('versions.create', { label: 'one' })), 'version')
    aliceEditor.commands.setContent(V2)
    await waitFor(() => JSON.stringify(serverContent(app!, id)) === JSON.stringify(canonical(V2)))
    const two = idOf(ok(await alice.ask('versions.create', { label: 'two' })), 'version')
    const THIRD = docOf(paragraph('the present'))
    aliceEditor.commands.setContent(THIRD)
    await waitFor(() => shows(bobEditor, THIRD))

    const [a, b] = await Promise.all([
      alice.ask('versions.restore', { versionId: one }),
      bob.ask('versions.restore', { versionId: two }),
    ])

    ok(a)
    ok(b)
    await waitFor(() => JSON.stringify(aliceEditor.getJSON()) === JSON.stringify(bobEditor.getJSON()))
    const final = JSON.stringify(canonical(aliceEditor.getJSON()))
    expect([JSON.stringify(canonical(V1)), JSON.stringify(canonical(V2))]).toContain(final)
    expect(JSON.stringify(serverContent(app, id))).toBe(final)
  })
})
