import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { COLLAB_FIELD, createEditorExtensions } from '@collab/editor-schema'
import { TiptapTransformer } from '@hocuspocus/transformer'
import type { JSONContent } from '@tiptap/core'
import * as Y from 'yjs'
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest'

import { createDocumentStore, type DocumentStore } from '../src/db/document-store.js'
import { createPool, type Pool } from '../src/db/pool.js'
import { createLogger } from '../src/logger.js'
import { quillHtmlToDoc } from '../scripts/legacy/convert.js'
import { importRooms, readLegacyRooms, type LegacyRoom } from '../scripts/legacy/import.js'

/** A compact, readable rendering of a document, so expectations fit on one line. Null attributes are omitted. */
function outline(node: JSONContent): string {
  const shownAttrs = (attrs: Record<string, unknown> | undefined) => {
    const entries = Object.entries(attrs ?? {}).filter(([key, value]) => value !== null && key !== 'start' && key !== 'type')
    return entries.length > 0 ? JSON.stringify(Object.fromEntries(entries)) : ''
  }

  if (node.type === 'text') {
    const marks = (node.marks ?? []).map((mark) => mark.type + shownAttrs(mark.attrs)).join(',')
    return JSON.stringify(node.text) + (marks ? `{${marks}}` : '')
  }
  return `${node.type ?? '?'}${shownAttrs(node.attrs)}(${(node.content ?? []).map(outline).join(' ')})`
}

const UI = '<span class="ql-ui" contenteditable="false"></span>'

describe('quillHtmlToDoc: HTML captured from real Quill 2.0.2 (the version the legacy page loaded)', () => {
  it.each<[string, string, string]>([
    ['headings', '<h1>Title</h1><h3>Body</h3><p><br></p>', 'doc(heading{"level":1}("Title") heading{"level":3}("Body") paragraph())'],
    [
      'bold, italic, underline and combinations',
      '<p><strong>bold</strong> <em>italic</em> <u>under</u> <strong><em>mix</em></strong></p><p><br></p>',
      'doc(paragraph("bold"{bold} " " "italic"{italic} " " "under"{underline} " " "mix"{bold,italic}) paragraph())',
    ],
    [
      'a bullet list (Quill writes it as <ol data-list="bullet">, which must NOT become a numbered list)',
      `<ol><li data-list="bullet">${UI}one</li><li data-list="bullet">${UI}two</li></ol><p><br></p>`,
      'doc(bulletList(listItem(paragraph("one")) listItem(paragraph("two"))) paragraph())',
    ],
    [
      'a numbered list',
      `<ol><li data-list="ordered">${UI}first</li><li data-list="ordered">${UI}second</li></ol><p><br></p>`,
      'doc(orderedList(listItem(paragraph("first")) listItem(paragraph("second"))) paragraph())',
    ],
    [
      'bullet and numbered items mixed inside ONE <ol>, which must be split into two lists',
      `<ol><li data-list="bullet">${UI}a</li><li data-list="bullet">${UI}b</li><li data-list="ordered">${UI}c</li><li data-list="ordered">${UI}d</li></ol><p><br></p>`,
      'doc(bulletList(listItem(paragraph("a")) listItem(paragraph("b"))) orderedList(listItem(paragraph("c")) listItem(paragraph("d"))) paragraph())',
    ],
    [
      'text colour and background colour',
      '<p><span style="color: rgb(230, 0, 0);">red text</span> and <span style="background-color: rgb(255, 255, 0);">yellow back</span></p><p><br></p>',
      'doc(paragraph("red text"{textStyle{"color":"rgb(230, 0, 0)"}} " and " "yellow back"{textStyle{"backgroundColor":"rgb(255, 255, 0)"}}) paragraph())',
    ],
    [
      'alignment classes',
      '<p class="ql-align-center">center</p><p class="ql-align-right">right</p><p class="ql-align-justify">justify</p><p><br></p>',
      'doc(paragraph{"textAlign":"center"}("center") paragraph{"textAlign":"right"}("right") paragraph{"textAlign":"justify"}("justify") paragraph())',
    ],
    ['an aligned heading', '<h2 class="ql-align-center">Centered title</h2><p><br></p>', 'doc(heading{"textAlign":"center","level":2}("Centered title") paragraph())'],
    ['empty lines (<p><br></p>) become empty paragraphs, not paragraphs holding a hard break', '<p>before</p><p><br></p><p>after</p><p><br></p>', 'doc(paragraph("before") paragraph() paragraph("after") paragraph())'],
    [
      'text that merely LOOKS like HTML (it was typed, so it must stay text)',
      '<p>&lt;script&gt;alert(1)&lt;/script&gt; &amp; &lt;b&gt;not bold&lt;/b&gt;</p><p><br></p>',
      'doc(paragraph("<script>alert(1)</script> & <b>not bold</b>") paragraph())',
    ],
    [
      'the real content of the one legacy room that had any',
      '<h2>Demo Content</h2><p>Preset build with <code>snow</code> theme, and some common formats.</p><p><br></p>',
      'doc(heading{"level":2}("Demo Content") paragraph("Preset build with " "snow"{code} " theme, and some common formats.") paragraph())',
    ],
  ])('%s', (_name, html, expected) => {
    expect(outline(quillHtmlToDoc(html))).toBe(expected)
  })

  it('turns empty or whitespace-only input into one empty paragraph', () => {
    expect(outline(quillHtmlToDoc(''))).toBe('doc(paragraph())')
    expect(outline(quillHtmlToDoc('   '))).toBe('doc(paragraph())')
  })

  it('does not store empty-string attributes (the parser says "" where the editor says null)', () => {
    expect(JSON.stringify(quillHtmlToDoc('<p><span style="color: red;">x</span></p>'))).not.toContain('""')
  })
})

describe('quillHtmlToDoc: the legacy HTML is UNTRUSTED and is neutralised by the schema', () => {
  it.each<[string, string, string]>([
    ['a script element and its contents', '<p>hi</p><script>alert(1)</script><p>there</p>', 'doc(paragraph("hi") paragraph("there"))'],
    ['an inline event handler', '<p>x<img src=x onerror="alert(1)"></p>', 'doc(paragraph("x"))'],
    ['an iframe', '<iframe src="https://evil.example"></iframe><p>after</p>', 'doc(paragraph("after"))'],
    ['event-handler and style attributes', '<p onclick="alert(1)" style="background:url(javascript:alert(1))">text</p>', 'doc(paragraph("text"))'],
  ])('drops %s', (_name, html, expected) => {
    expect(outline(quillHtmlToDoc(html))).toBe(expected)
  })

  it('drops a javascript: link but keeps a normal one next to it', () => {
    const doc = quillHtmlToDoc('<p><a href="javascript:alert(1)">click</a> and <a href="https://ok.example/">fine</a></p>')

    const text = outline(doc)
    expect(text).not.toContain('javascript:')
    expect(text).toContain('"fine"{link{"href":"https://ok.example/"')
    expect(text).toContain('"click and "') // the dangerous link's text survives, as plain text
  })
})

describe('importing a legacy database', () => {
  let dir: string
  let sqlitePath: string
  let pool: Pool
  let store: DocumentStore

  const insertRoom = (db: DatabaseSync, name: string, snapshots: string[]): void => {
    const { lastInsertRowid } = db.prepare('INSERT INTO documents_group (name) VALUES (?)').run(name)
    for (const html of snapshots) {
      db.prepare("INSERT INTO documents_document (content, updated_at, group_id) VALUES (?, datetime('now'), ?)").run(html, lastInsertRowid)
    }
  }

  const rooms = {
    twoSnapshots: randomUUID(),
    empty: randomUUID(),
    hostile: randomUUID(),
    upper: randomUUID().toUpperCase(),
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'legacy-'))
    sqlitePath = join(dir, 'db.sqlite3')
    const db = new DatabaseSync(sqlitePath)
    // The same two tables the legacy Django app created.
    db.exec(`
      CREATE TABLE documents_group (id integer PRIMARY KEY AUTOINCREMENT, name varchar(100) NOT NULL);
      CREATE TABLE documents_document (id integer PRIMARY KEY AUTOINCREMENT, content text NOT NULL, updated_at datetime NOT NULL, group_id bigint NOT NULL REFERENCES documents_group (id));
    `)
    insertRoom(db, rooms.twoSnapshots, ['<p>old draft</p>', '<h2>Latest</h2><p>newest text</p>'])
    insertRoom(db, rooms.empty, [])
    insertRoom(db, 'favicon.ico', ['<p>a browser asked for /favicon.ico, so the legacy app created a "room"</p>'])
    insertRoom(db, rooms.hostile, ['<p>safe</p><script>alert(1)</script><p><a href="javascript:alert(1)">x</a></p>'])
    insertRoom(db, rooms.upper, ['<p>uppercase uuid</p>'])
    db.close()

    pool = createPool({ databaseUrl: inject('databaseUrl'), dbPoolMax: 4 }, createLogger('silent'))
    store = createDocumentStore(pool)
  })
  afterAll(async () => {
    await pool.end()
    await rm(dir, { recursive: true, force: true })
  })

  const storedOutline = async (id: string): Promise<string> => {
    const state = await store.load(id)
    if (!state) return 'MISSING'
    const doc = new Y.Doc()
    Y.applyUpdate(doc, state)
    return outline(TiptapTransformer.fromYdoc(doc, COLLAB_FIELD) as JSONContent)
  }
  const outcomeFor = (results: Awaited<ReturnType<typeof importRooms>>, room: string) => results.find((r) => r.room === room)

  it('reads every room with its LATEST snapshot (highest id) and its snapshot count', () => {
    const read = readLegacyRooms(sqlitePath)

    expect(read.map((r) => r.name)).toEqual([rooms.twoSnapshots, rooms.empty, 'favicon.ico', rooms.hostile, rooms.upper])
    expect(read[0]).toMatchObject({ html: '<h2>Latest</h2><p>newest text</p>', snapshots: 2 })
    expect(read[1]).toMatchObject({ html: null, snapshots: 0 })
  })

  it('does not write anything in a dry run', async () => {
    const results = await importRooms(readLegacyRooms(sqlitePath), store, { dryRun: true })

    expect(outcomeFor(results, rooms.twoSnapshots)?.outcome).toBe('would-import')
    expect(await store.load(rooms.twoSnapshots)).toBeNull()
  })

  it('imports valid rooms and skips, with a reason, the ones it must not import', async () => {
    const results = await importRooms(readLegacyRooms(sqlitePath), store)

    expect(outcomeFor(results, rooms.twoSnapshots)?.outcome).toBe('imported')
    expect(outcomeFor(results, rooms.hostile)?.outcome).toBe('imported')
    expect(outcomeFor(results, rooms.empty)).toMatchObject({ outcome: 'skipped', reason: 'no saved content' })
    expect(outcomeFor(results, 'favicon.ico')).toMatchObject({ outcome: 'skipped', reason: expect.stringContaining('UUID') as unknown })
    expect(outcomeFor(results, rooms.upper)?.outcome).toBe('skipped')

    expect(await storedOutline(rooms.twoSnapshots)).toBe('doc(heading{"level":2}("Latest") paragraph("newest text"))')
    expect(await storedOutline(rooms.hostile)).toBe('doc(paragraph("safe") paragraph("x"))')
    expect(await store.load(rooms.empty)).toBeNull()
  })

  it('is idempotent: a second run skips everything that is already there', async () => {
    await importRooms(readLegacyRooms(sqlitePath), store)

    const second = await importRooms(readLegacyRooms(sqlitePath), store)

    expect(second.filter((r) => r.outcome === 'imported')).toEqual([])
    expect(outcomeFor(second, rooms.twoSnapshots)).toMatchObject({ outcome: 'skipped', reason: expect.stringContaining('already exists') as unknown })
  })

  it('NEVER overwrites or merges into a document that already exists', async () => {
    const id = randomUUID()
    const existing = TiptapTransformer.toYdoc(
      { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'written in the new editor' }] }] },
      COLLAB_FIELD,
      createEditorExtensions(),
    )
    await store.save(id, Y.encodeStateAsUpdate(existing))
    const room: LegacyRoom = { name: id, html: '<p>old legacy text</p>', snapshots: 1 }

    const [result] = await importRooms([room], store)

    expect(result?.outcome).toBe('skipped')
    expect(await storedOutline(id)).toBe('doc(paragraph("written in the new editor"))') // untouched, no duplicated text
  })

  it('reports a failure for one room and still imports the others', async () => {
    const good = { name: randomUUID(), html: '<p>good</p>', snapshots: 1 }
    const bad = { name: randomUUID(), html: '<p>bad</p>', snapshots: 1 }
    const flaky: DocumentStore = {
      load: (id) => store.load(id),
      save: (id, state) => (id === bad.name ? Promise.reject(new Error('disk full')) : store.save(id, state)),
    }

    const results = await importRooms([bad, good], flaky)

    expect(results).toEqual([
      { room: bad.name, outcome: 'failed', reason: 'disk full' },
      { room: good.name, outcome: 'imported' },
    ])
  })
})
