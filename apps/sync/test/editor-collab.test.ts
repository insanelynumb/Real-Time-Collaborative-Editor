// @vitest-environment jsdom
/// <reference lib="dom" />
import { randomUUID } from 'node:crypto'

import { COLLAB_FIELD, createEditorExtensions, createEmptyDoc } from '@collab/editor-schema'
import { TiptapTransformer } from '@hocuspocus/transformer'
import { Editor, getSchema, type JSONContent } from '@tiptap/core'
import Collaboration from '@tiptap/extension-collaboration'
import * as Y from 'yjs'
import { afterEach, describe, expect, it } from 'vitest'

import { startTestApp, type TestApp } from './helpers/app.js'
import { connectClient, waitFor, withTimeout, type TestClient } from './helpers/client.js'

/**
 * REAL TIPTAP EDITORS, real binding (@tiptap/y-tiptap), real server, real database.
 * This is the closest thing to two browsers without a browser.
 */

interface Peer {
  client: TestClient
  editor: Editor
}

let app: TestApp | undefined
const peers: Peer[] = []
const editors: Editor[] = []

async function open(port: number, id: string): Promise<Peer> {
  const client = connectClient(port, id)
  await withTimeout(client.synced, 5000, 'sync before mounting the editor')
  // The editor is mounted only AFTER the first sync, exactly like the web app does.
  const editor = new Editor({
    extensions: [...createEditorExtensions(), Collaboration.configure({ document: client.ydoc })],
  })
  const peer = { client, editor }
  peers.push(peer)
  editors.push(editor)
  return peer
}

afterEach(async () => {
  editors.splice(0).forEach((e) => e.destroy())
  peers.splice(0).forEach((p) => p.client.destroy())
  await app?.stop()
  app = undefined
})

const paragraph = (text: string, marks?: JSONContent['marks']): JSONContent => ({
  type: 'paragraph',
  content: [{ type: 'text', text, ...(marks ? { marks } : {}) }],
})
const sameJson = (a: Peer, b: Peer) => JSON.stringify(a.editor.getJSON()) === JSON.stringify(b.editor.getJSON())
const textOf = (p: Peer) => p.editor.getText()

// A live editor fills in schema defaults (`textAlign: null`); JSON written by the server-side
// transformer omits them. They are the same document, so compare after ProseMirror normalises both.
const schema = getSchema(createEditorExtensions())
const normalize = (json: JSONContent): JSONContent => schema.nodeFromJSON(json).toJSON() as JSONContent

describe('Tiptap editors collaborating through the real server', () => {
  it('start with exactly one empty paragraph when opened at the same moment', async () => {
    app = await startTestApp()
    const id = randomUUID()

    const opened = await Promise.all([open(app.port, id), open(app.port, id), open(app.port, id)])
    await new Promise((resolve) => setTimeout(resolve, 200))

    for (const peer of opened) expect(normalize(peer.editor.getJSON())).toEqual(normalize(createEmptyDoc()))
  })

  it('show each other’s edits, including formatting', async () => {
    app = await startTestApp()
    const id = randomUUID()
    const [a, b] = await Promise.all([open(app.port, id), open(app.port, id)])

    a.editor.commands.setContent({
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Title' }] },
        paragraph('bold words', [{ type: 'bold' }]),
      ],
    })

    await waitFor(() => sameJson(a, b) && textOf(b).includes('bold words'), { message: 'B to show A’s content' })
    const json = b.editor.getJSON()
    expect(json.content?.[0]).toMatchObject({ type: 'heading', attrs: { level: 2 } })
    expect(json.content?.[1]?.content?.[0]?.marks).toEqual([{ type: 'bold' }])
  })

  it('merge text typed at the same moment instead of overwriting', async () => {
    app = await startTestApp()
    const id = randomUUID()
    const [a, b] = await Promise.all([open(app.port, id), open(app.port, id)])

    // Both type into the (shared, empty) first paragraph before either update arrives.
    a.editor.commands.insertContentAt(1, 'ALICE ')
    b.editor.commands.insertContentAt(1, 'BOB ')

    await waitFor(() => sameJson(a, b) && textOf(a).length === 'ALICE BOB '.length, { message: 'both edits merged' })
    expect(textOf(a)).toContain('ALICE')
    expect(textOf(a)).toContain('BOB')
  })

  describe('interoperability between the server’s y-prosemirror and the browsers’ y-tiptap', () => {
    it('the server reads back exactly what an editor wrote', async () => {
      app = await startTestApp()
      const id = randomUUID()
      const a = await open(app.port, id)
      a.editor.commands.setContent({
        type: 'doc',
        content: [
          { type: 'heading', attrs: { level: 1, textAlign: 'center' }, content: [{ type: 'text', text: 'Hi' }] },
          paragraph('plain'),
          paragraph('coloured', [{ type: 'textStyle', attrs: { color: '#ff0000' } }, { type: 'italic' }]),
        ],
      })
      await waitFor(() => (app?.app.server.hocuspocus.documents.get(id)?.getXmlFragment(COLLAB_FIELD).length ?? 0) === 3, {
        message: 'the server to hold the edit',
      })

      const serverDoc = app.app.server.hocuspocus.documents.get(id) as Y.Doc
      expect(normalize(TiptapTransformer.fromYdoc(serverDoc, COLLAB_FIELD) as JSONContent)).toEqual(
        normalize(a.editor.getJSON()),
      )
    })

    it('an editor shows exactly what the server-side transformer wrote (the legacy-import path)', async () => {
      app = await startTestApp()
      const id = randomUUID()
      const content: JSONContent = {
        type: 'doc',
        content: [
          { type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: 'Imported' }] },
          {
            type: 'bulletList',
            content: [
              { type: 'listItem', content: [paragraph('one')] },
              { type: 'listItem', content: [paragraph('two', [{ type: 'underline' }])] },
            ],
          },
          paragraph('with code', [{ type: 'code' }]),
        ],
      }
      const imported = TiptapTransformer.toYdoc(content, COLLAB_FIELD, createEditorExtensions())
      await app.store.save(id, Y.encodeStateAsUpdate(imported))

      const viewer = await open(app.port, id)

      await waitFor(() => viewer.editor.getText().includes('Imported'), { message: 'the imported content to load' })
      expect(normalize(viewer.editor.getJSON())).toEqual(normalize(content))
    })
  })

  describe('hostile content that arrives through the CRDT, bypassing every editor command', () => {
    const renderLink = async (href: string): Promise<string> => {
      app ??= await startTestApp()
      const id = randomUUID()
      const doc = TiptapTransformer.toYdoc(
        { type: 'doc', content: [paragraph('click me', [{ type: 'link', attrs: { href } }])] },
        COLLAB_FIELD,
        createEditorExtensions(),
      )
      await app.store.save(id, Y.encodeStateAsUpdate(doc))
      const viewer = await open(app.port, id)
      await waitFor(() => viewer.editor.getText().includes('click me'), { message: 'content to load' })
      return viewer.editor.getHTML()
    }

    it('keeps a normal https link working, with safe rel attributes (control for the tests below)', async () => {
      const html = await renderLink('https://example.com/page')

      expect(html).toContain('href="https://example.com/page"')
      expect(html).toContain('rel="noopener noreferrer nofollow"')
    })

    it.each([
      'javascript:alert(document.cookie)',
      '  JaVaScRiPt:alert(1)',
      'data:text/html,<script>alert(1)</script>',
    ])('neutralises the dangerous link target %j', async (href) => {
      const html = await renderLink(href)

      expect(html).toContain('href=""')
      expect(html.toLowerCase()).not.toContain('javascript:')
      expect(html.toLowerCase()).not.toContain('data:text')
    })

    it('drops content whose node type is not in the schema instead of crashing', async () => {
      app = await startTestApp()
      const id = randomUUID()
      const ydoc = new Y.Doc()
      const fragment = ydoc.getXmlFragment(COLLAB_FIELD)
      const alien = new Y.XmlElement('scriptNode')
      alien.insert(0, [new Y.XmlText('alert(1)')])
      const ok = new Y.XmlElement('paragraph')
      ok.insert(0, [new Y.XmlText('fine')])
      fragment.insert(0, [alien, ok])
      await app.store.save(id, Y.encodeStateAsUpdate(ydoc))

      const viewer = await open(app.port, id)

      await waitFor(() => viewer.editor.getText().includes('fine'), { message: 'the valid content to render' })
      expect(viewer.editor.getHTML()).not.toContain('scriptNode')
    })

    describe('content from a NEWER app version that this version does not understand', () => {
      const seedWithUnknownNode = async (id: string) => {
        const ydoc = new Y.Doc()
        const unknown = new Y.XmlElement('futureChart')
        unknown.insert(0, [new Y.XmlText('precious content')])
        const known = new Y.XmlElement('paragraph')
        known.insert(0, [new Y.XmlText('known text')])
        ydoc.getXmlFragment(COLLAB_FIELD).insert(0, [unknown, known])
        await (app as TestApp).store.save(id, Y.encodeStateAsUpdate(ydoc))
      }
      // Real node names. (Y.XmlFragment#toString lower-cases element names, so matching on it is unreliable.)
      const namesIn = (fragment: Y.XmlFragment | undefined): string[] | undefined =>
        fragment?.toArray().map((node) => (node instanceof Y.XmlElement ? node.nodeName : '#text'))
      const liveNames = (id: string) =>
        namesIn((app as TestApp).app.server.hocuspocus.documents.get(id)?.getXmlFragment(COLLAB_FIELD))
      const storedNames = async (id: string) => {
        const doc = new Y.Doc()
        Y.applyUpdate(doc, (await (app as TestApp).store.load(id)) as Uint8Array)
        return namesIn(doc.getXmlFragment(COLLAB_FIELD))
      }

      it('is DESTROYED for everyone by the default editor settings (the hazard)', async () => {
        app = await startTestApp()
        const id = randomUUID()
        await seedWithUnknownNode(id)
        expect(await storedNames(id)).toContain('futureChart') // guard: the test data really has it

        await open(app.port, id) // an ordinary editor, default settings

        await waitFor(() => liveNames(id) !== undefined && !liveNames(id)?.includes('futureChart'), {
          message: 'the unknown node to be stripped and the deletion synced to the server',
        })
      })

      it('is KEPT when the content check is on and collaboration is detached (what the web app does)', async () => {
        app = await startTestApp()
        const id = randomUUID()
        await seedWithUnknownNode(id)
        const client = connectClient(app.port, id)
        await withTimeout(client.synced, 5000, 'sync')
        let reported: Error | undefined
        const editor = new Editor({
          extensions: [...createEditorExtensions(), Collaboration.configure({ document: client.ydoc })],
          enableContentCheck: true,
          onContentError: ({ error, disableCollaboration }) => {
            reported = error
            disableCollaboration()
          },
        })
        peers.push({ client, editor })
        editors.push(editor)

        await waitFor(() => reported !== undefined, { message: 'the editor to report the unknown content' })
        await new Promise((resolve) => setTimeout(resolve, 400)) // long enough for a bad deletion to sync

        expect(liveNames(id)).toEqual(['futureChart', 'paragraph'])
      })
    })
  })
})
