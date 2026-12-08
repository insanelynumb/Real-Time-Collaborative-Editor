import { createEditorExtensions } from '@collab/editor-schema'
import { Editor, type JSONContent } from '@tiptap/core'
import Collaboration from '@tiptap/extension-collaboration'
import * as Y from 'yjs'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { anchorFromSelection, type Range } from './anchors.ts'
import {
  CommentHighlights,
  RECOMPUTE_DELAY_MS,
  readCommentState,
  scrollToThread,
  setCommentState,
  threadClass,
  type HighlightThread,
  type ThreadStatuses,
} from './highlights.ts'

interface Browser {
  editor: Editor
  doc: Y.Doc
  clicked: string[]
  statusReports: Array<{ statuses: ThreadStatuses; ready: boolean }>
  /** How many updates this browser has sent to the shared document. */
  sent: () => number
}

const editors: Editor[] = []
const teardown: Array<() => void> = []

/** Two (or more) browsers sharing one document. Each has the highlight extension, like the real app. */
function browsers(count = 2): Browser[] {
  const docs = Array.from({ length: count }, () => new Y.Doc())
  docs.forEach((doc) => {
    doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === 'peer') return
      docs.filter((other) => other !== doc).forEach((other) => Y.applyUpdate(other, update, 'peer'))
    })
  })
  return docs.map((doc) => {
    const clicked: string[] = []
    const statusReports: Browser['statusReports'] = []
    let sent = 0
    doc.on('update', (_update: Uint8Array, origin: unknown) => {
      if (origin !== 'peer') sent += 1
    })
    const editor = new Editor({
      extensions: [
        ...createEditorExtensions(),
        Collaboration.configure({ document: doc }),
        CommentHighlights.configure({
          onThreadClick: (id) => clicked.push(id),
          onStatus: (statuses, ready) => statusReports.push({ statuses, ready }),
        }),
      ],
    })
    editors.push(editor)
    return { editor, doc, clicked, statusReports, sent: () => sent }
  })
}
afterEach(() => {
  teardown.splice(0).forEach((fn) => fn())
  editors.splice(0).forEach((editor) => editor.destroy())
  vi.restoreAllMocks()
})

const paragraph = (text: string): JSONContent => ({ type: 'paragraph', content: [{ type: 'text', text }] })
const write = (editor: Editor, ...texts: string[]) => editor.commands.setContent({ type: 'doc', content: texts.map(paragraph) })

function find(editor: Editor, words: string): Range {
  let found: Range | null = null
  editor.state.doc.descendants((node, pos) => {
    if (found === null && node.isText) {
      const index = node.text?.indexOf(words) ?? -1
      if (index >= 0) found = { from: pos + index, to: pos + index + words.length }
    }
  })
  if (found === null) throw new Error(`"${words}" is not in the document`)
  return found
}

/** A thread about `words`, made the way the app makes one: select, then take the anchor. */
function threadAbout(editor: Editor, id: string, words: string): HighlightThread {
  editor.commands.setTextSelection(find(editor, words))
  const made = anchorFromSelection(editor.state)
  if (made === null) throw new Error('no anchor')
  editor.commands.setTextSelection(1) // the selection moves on, as it does when someone clicks into the panel
  return { id, anchor: made.anchor, quote: made.quote }
}

const painted = (editor: Editor, id: string): string[] =>
  Array.from(editor.view.dom.querySelectorAll(`.${threadClass(id)}`)).map((el) => el.textContent ?? '')
const draftText = (editor: Editor): string[] =>
  Array.from(editor.view.dom.querySelectorAll('.comment-draft')).map((el) => el.textContent ?? '')

const settle = () => new Promise((resolve) => setTimeout(resolve, RECOMPUTE_DELAY_MS + 80))

describe('painting', () => {
  it('highlights the words of each thread, and only those', () => {
    const [a] = browsers(1) as [Browser]
    write(a.editor, 'Hello brave new world', 'A second paragraph')
    const one = threadAbout(a.editor, 'one', 'brave new')
    const two = threadAbout(a.editor, 'two', 'second')

    setCommentState(a.editor, { threads: [one, two] })

    expect(painted(a.editor, 'one')).toEqual(['brave new'])
    expect(painted(a.editor, 'two')).toEqual(['second'])
    expect(a.editor.view.dom.querySelectorAll('.comment-highlight')).toHaveLength(2)
  })

  it('shows another browser the same words', () => {
    const [a, b] = browsers() as [Browser, Browser]
    write(a.editor, 'Hello brave new world')
    const thread = threadAbout(a.editor, 'one', 'brave new')

    setCommentState(b.editor, { threads: [thread] })

    expect(painted(b.editor, 'one')).toEqual(['brave new'])
  })

  it('marks the active thread differently, and changes with it', () => {
    const [a] = browsers(1) as [Browser]
    write(a.editor, 'Hello brave new world', 'A second paragraph')
    const one = threadAbout(a.editor, 'one', 'brave new')
    const two = threadAbout(a.editor, 'two', 'second')
    setCommentState(a.editor, { threads: [one, two], activeId: 'two' })

    const active = () => Array.from(a.editor.view.dom.querySelectorAll('.comment-highlight-active')).map((e) => e.textContent)
    expect(active()).toEqual(['second'])

    setCommentState(a.editor, { activeId: 'one' })
    expect(active()).toEqual(['brave new'])

    setCommentState(a.editor, { activeId: null })
    expect(active()).toEqual([])
  })

  it('paints the selection being commented on, and clears it', () => {
    const [a] = browsers(1) as [Browser]
    write(a.editor, 'Hello brave new world')
    const { anchor, quote } = threadAbout(a.editor, 'x', 'new world')

    setCommentState(a.editor, { draft: { anchor, quote } })
    expect(draftText(a.editor)).toEqual(['new world'])

    setCommentState(a.editor, { draft: null })
    expect(draftText(a.editor)).toEqual([])
  })

  it('paints across paragraphs', () => {
    const [a] = browsers(1) as [Browser]
    write(a.editor, 'First paragraph', 'Second paragraph')
    a.editor.commands.setTextSelection({ from: find(a.editor, 'paragraph').from, to: find(a.editor, 'Second').to })
    const made = anchorFromSelection(a.editor.state)!
    setCommentState(a.editor, { threads: [{ id: 'span', anchor: made.anchor, quote: made.quote }] })

    expect(painted(a.editor, 'span')).toEqual(['paragraph', 'Second'])
  })

  it('clears everything when given no threads', () => {
    const [a] = browsers(1) as [Browser]
    write(a.editor, 'Hello brave new world')
    setCommentState(a.editor, { threads: [threadAbout(a.editor, 'one', 'brave')] })
    expect(painted(a.editor, 'one')).toHaveLength(1)

    setCommentState(a.editor, { threads: [] })

    expect(a.editor.view.dom.querySelectorAll('.comment-highlight')).toHaveLength(0)
  })

  it('paints two threads that overlap', () => {
    const [a] = browsers(1) as [Browser]
    write(a.editor, 'Hello brave new world')
    const wide = threadAbout(a.editor, 'wide', 'brave new world')
    const narrow = threadAbout(a.editor, 'narrow', 'new')
    setCommentState(a.editor, { threads: [wide, narrow] })

    expect(painted(a.editor, 'wide').join('')).toBe('brave new world')
    expect(painted(a.editor, 'narrow')).toEqual(['new'])
  })

  it('works for someone who cannot edit (a commenter or viewer-style read-only editor)', () => {
    const [a, b] = browsers(2) as [Browser, Browser]
    b.editor.setEditable(false)
    write(a.editor, 'Hello brave new world')
    const thread = threadAbout(a.editor, 'one', 'brave new')

    setCommentState(b.editor, { threads: [thread] })

    expect(painted(b.editor, 'one')).toEqual(['brave new'])
    // ...and a read-only reader can select words and make an anchor from them.
    b.editor.commands.setTextSelection(find(b.editor, 'world'))
    expect(anchorFromSelection(b.editor.state)?.quote).toBe('world')
  })
})

describe('writing nothing to the shared document', () => {
  it('sends no update to anyone for highlighting, activating, drafting or clearing', async () => {
    const [a, b] = browsers() as [Browser, Browser]
    write(a.editor, 'Hello brave new world')
    const thread = threadAbout(a.editor, 'one', 'brave new')
    const before = [a.sent(), b.sent()]
    const stateBefore = Y.encodeStateAsUpdate(a.doc)

    setCommentState(b.editor, { threads: [thread] })
    setCommentState(b.editor, { activeId: 'one' })
    setCommentState(b.editor, { draft: { anchor: thread.anchor, quote: thread.quote } })
    setCommentState(b.editor, { draft: null, threads: [] })
    await settle()

    expect([a.sent(), b.sent()]).toEqual(before)
    expect(Y.encodeStateAsUpdate(a.doc)).toEqual(stateBefore)
  })
})

describe('following the text', () => {
  it('keeps the right words highlighted when someone ELSE types before them', () => {
    const [a, b] = browsers() as [Browser, Browser]
    write(a.editor, 'Hello brave new world')
    const thread = threadAbout(a.editor, 'one', 'brave new')
    setCommentState(a.editor, { threads: [thread] })

    b.editor.commands.insertContentAt(1, 'A long new beginning. ')

    expect(painted(a.editor, 'one')).toEqual(['brave new'])
  })

  it('keeps the right words highlighted while YOU type before them, at once and after it settles', async () => {
    const [a] = browsers(1) as [Browser]
    write(a.editor, 'Hello brave new world')
    setCommentState(a.editor, { threads: [threadAbout(a.editor, 'one', 'brave new')] })

    for (const word of ['one ', 'two ', 'three ']) a.editor.commands.insertContentAt(1, word)
    expect(painted(a.editor, 'one')).toEqual(['brave new']) // carried by position mapping, no flicker

    await settle()
    expect(painted(a.editor, 'one')).toEqual(['brave new']) // and confirmed against Yjs
  })

  it('grows when words are typed inside, and not when typed at either edge', async () => {
    const [a] = browsers(1) as [Browser]
    write(a.editor, 'Hello brave new world')
    setCommentState(a.editor, { threads: [threadAbout(a.editor, 'one', 'brave new')] })

    a.editor.commands.insertContentAt(find(a.editor, 'new').from, 'and ')
    a.editor.commands.insertContentAt(find(a.editor, 'brave').from, 'very ')
    a.editor.commands.insertContentAt(find(a.editor, 'and new').to, 'er')

    expect(painted(a.editor, 'one').join('')).toBe('brave and new')
    await settle()
    expect(painted(a.editor, 'one').join('')).toBe('brave and new')
  })

  it('reports a thread\'s STATUS when it changes, not when its words merely move', async () => {
    const [a] = browsers(1) as [Browser]
    write(a.editor, 'Hello brave new world')
    setCommentState(a.editor, { threads: [threadAbout(a.editor, 'one', 'brave new')] })
    await settle()
    const before = a.statusReports.length
    expect(a.statusReports.at(-1)).toEqual({ statuses: { one: 'exact' }, ready: true })

    for (let n = 0; n < 20; n += 1) a.editor.commands.insertContentAt(1, 'x')
    await settle()

    // Twenty keystrokes shifted the words by twenty places, but nothing the page cares about changed.
    expect(a.statusReports.length).toBe(before)
    expect(readCommentState(a.editor).ranges.one?.from).toBe(find(a.editor, 'brave new').from)
  })

  it('stops highlighting words that were deleted, and reports them lost', () => {
    const [a, b] = browsers() as [Browser, Browser]
    write(a.editor, 'Hello brave new world')
    setCommentState(a.editor, { threads: [threadAbout(a.editor, 'one', 'brave new')] })

    b.editor.commands.deleteRange(find(b.editor, 'brave new'))

    expect(painted(a.editor, 'one')).toEqual([])
    expect(readCommentState(a.editor).ranges.one).toBeNull()
    expect(a.statusReports.at(-1)?.statuses).toEqual({ one: 'lost' })
  })

  it('finds the words again after the paragraph becomes a heading, and reports it as approximate', () => {
    const [a, b] = browsers() as [Browser, Browser]
    write(a.editor, 'Hello brave new world', 'Another paragraph')
    setCommentState(a.editor, { threads: [threadAbout(a.editor, 'one', 'brave new')] })

    b.editor.chain().setTextSelection(3).setHeading({ level: 2 }).run()

    expect(painted(a.editor, 'one')).toEqual(['brave new'])
    expect(readCommentState(a.editor).ranges.one?.approximate).toBe(true)
    expect(a.statusReports.at(-1)?.statuses).toEqual({ one: 'approximate' })
    expect(a.editor.view.dom.querySelector(`h2 .${threadClass('one')}`)).not.toBeNull()
  })

  it('after YOU turn the paragraph into a heading the words stay highlighted, and once settled are reported approximate', async () => {
    const [a] = browsers(1) as [Browser]
    write(a.editor, 'Hello brave new world', 'Another paragraph')
    setCommentState(a.editor, { threads: [threadAbout(a.editor, 'one', 'brave new')] })
    await settle()
    expect(a.statusReports.at(-1)?.statuses).toEqual({ one: 'exact' })

    a.editor.chain().setTextSelection(3).setHeading({ level: 2 }).run()
    expect(painted(a.editor, 'one')).toEqual(['brave new']) // carried by mapping, instantly

    await settle() // the re-check against Yjs: the anchor was orphaned, the words were found again
    expect(painted(a.editor, 'one')).toEqual(['brave new'])
    expect(a.statusReports.at(-1)?.statuses).toEqual({ one: 'approximate' })
  })

  it('does not fall over if the editor is destroyed while a re-check is pending', async () => {
    const [a] = browsers(1) as [Browser]
    write(a.editor, 'Hello brave new world')
    setCommentState(a.editor, { threads: [threadAbout(a.editor, 'one', 'brave new')] })

    a.editor.commands.insertContentAt(1, 'x')
    a.editor.destroy()

    await expect(settle()).resolves.not.toThrow()
  })
})

describe('clicking a highlight', () => {
  /** Click the highlighted piece of text that reads exactly `words`. */
  const click = (editor: Editor, words: string) => {
    const target = Array.from(editor.view.dom.querySelectorAll('.comment-highlight')).find((el) => el.textContent === words)
    if (target === undefined) throw new Error(`nothing highlighted reads "${words}"`)
    target.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  }

  it('tells the page which thread was clicked', () => {
    const [a] = browsers(1) as [Browser]
    write(a.editor, 'Hello brave new world')
    setCommentState(a.editor, { threads: [threadAbout(a.editor, 'one', 'brave new')] })

    click(a.editor, 'brave new')

    expect(a.clicked).toEqual(['one'])
  })

  it('picks the most specific thread where two overlap, and the wide one outside the overlap', () => {
    const [a] = browsers(1) as [Browser]
    write(a.editor, 'Hello brave new world')
    const wide = threadAbout(a.editor, 'wide', 'brave new world')
    const narrow = threadAbout(a.editor, 'narrow', 'new')
    // List the wide thread first, so "the first one wins" would give the wrong answer.
    setCommentState(a.editor, { threads: [wide, narrow] })

    click(a.editor, 'new')
    click(a.editor, 'brave ')

    expect(a.clicked).toEqual(['narrow', 'wide'])
  })

  it('does not treat the end of a drag-selection as a click on the comment', () => {
    const [a] = browsers(1) as [Browser]
    write(a.editor, 'Hello brave new world')
    setCommentState(a.editor, { threads: [threadAbout(a.editor, 'one', 'brave new')] })
    a.editor.commands.setTextSelection(find(a.editor, 'Hello'))

    click(a.editor, 'brave new')

    expect(a.clicked).toEqual([])
  })

  it('ignores a click anywhere else', () => {
    const [a] = browsers(1) as [Browser]
    write(a.editor, 'Hello brave new world')
    setCommentState(a.editor, { threads: [threadAbout(a.editor, 'one', 'brave new')] })

    a.editor.view.dom.querySelector('p')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(a.clicked).toEqual([])
  })

  it('does not report the draft as a thread', () => {
    const [a] = browsers(1) as [Browser]
    write(a.editor, 'Hello brave new world')
    const { anchor, quote } = threadAbout(a.editor, 'x', 'brave')
    setCommentState(a.editor, { draft: { anchor, quote } })

    a.editor.view.dom.querySelector('.comment-draft')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(a.clicked).toEqual([])
  })
})

describe('readiness and scrolling', () => {
  it('says "not ready" and paints nothing for an editor that is not bound to a shared document', () => {
    const reports: Array<{ statuses: ThreadStatuses; ready: boolean }> = []
    const editor = new Editor({
      extensions: [
        ...createEditorExtensions(),
        CommentHighlights.configure({ onStatus: (statuses, ready) => reports.push({ statuses, ready }) }),
      ],
      content: '<p>Hello brave new world</p>',
    })
    editors.push(editor)

    setCommentState(editor, {
      threads: [{ id: 'one', quote: 'brave', anchor: { start: { item: { client: 1, clock: 1 } }, end: { item: { client: 1, clock: 5 } } } }],
    })

    expect(readCommentState(editor).ready).toBe(false)
    expect(editor.view.dom.querySelectorAll('.comment-highlight')).toHaveLength(0)
    expect(reports.at(-1)?.ready).toBe(false)
  })

  it('knows its own state: ready once bound, with the ranges it found', () => {
    const [a] = browsers(1) as [Browser]
    write(a.editor, 'Hello brave new world')
    setCommentState(a.editor, { threads: [threadAbout(a.editor, 'one', 'brave')] })

    const state = readCommentState(a.editor)

    expect(state.ready).toBe(true)
    expect(state.ranges.one).toMatchObject({ approximate: false })
  })

  it('scrolls a thread into view, and does nothing for one that is not there', () => {
    const [a] = browsers(1) as [Browser]
    write(a.editor, 'Hello brave new world')
    setCommentState(a.editor, { threads: [threadAbout(a.editor, 'one', 'brave new')] })
    const scroll = vi.fn()
    Element.prototype.scrollIntoView = scroll
    teardown.push(() => Reflect.deleteProperty(Element.prototype, 'scrollIntoView'))

    scrollToThread(a.editor, 'one')
    scrollToThread(a.editor, 'missing')

    expect(scroll).toHaveBeenCalledTimes(1)
    expect(scroll).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' })
  })

  it('does not scroll (or throw) where the browser has no scrollIntoView', () => {
    const [a] = browsers(1) as [Browser]
    write(a.editor, 'Hello brave new world')
    setCommentState(a.editor, { threads: [threadAbout(a.editor, 'one', 'brave new')] })
    expect(() => scrollToThread(a.editor, 'one')).not.toThrow()
  })

  it('setCommentState on a destroyed editor does nothing', () => {
    const [a] = browsers(1) as [Browser]
    a.editor.destroy()
    expect(() => setCommentState(a.editor, { threads: [] })).not.toThrow()
  })
})
