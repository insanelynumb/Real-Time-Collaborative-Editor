import { createEditorExtensions } from '@collab/editor-schema'
import { Editor, type JSONContent } from '@tiptap/core'
import Collaboration from '@tiptap/extension-collaboration'
import type { Node } from '@tiptap/pm/model'
import * as Y from 'yjs'
import { afterEach, describe, expect, it } from 'vitest'

import { anchorFromSelection, anchorsAvailable, findQuote, locate, resolveAnchor, type Range } from './anchors.ts'
import type { Anchor } from './schemas.ts'

/** Two browsers: separate editors, each with its own Y.Doc, joined so every change reaches the other. */
const editors: Editor[] = []
function pair(): { a: Editor; b: Editor; docA: Y.Doc; docB: Y.Doc } {
  const docA = new Y.Doc()
  const docB = new Y.Doc()
  docA.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== 'peer') Y.applyUpdate(docB, update, 'peer')
  })
  docB.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== 'peer') Y.applyUpdate(docA, update, 'peer')
  })
  const open = (document: Y.Doc) => {
    const editor = new Editor({ extensions: [...createEditorExtensions(), Collaboration.configure({ document })] })
    editors.push(editor)
    return editor
  }
  return { a: open(docA), b: open(docB), docA, docB }
}
afterEach(() => editors.splice(0).forEach((editor) => editor.destroy()))

const paragraph = (text: string): JSONContent => ({ type: 'paragraph', content: [{ type: 'text', text }] })
const write = (editor: Editor, ...texts: string[]) => editor.commands.setContent({ type: 'doc', content: texts.map(paragraph) })

/** The editor positions of the first occurrence of `words`. */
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

/** Select `words` and anchor a comment to them. */
function anchorTo(editor: Editor, words: string): Anchor {
  const { from, to } = find(editor, words)
  editor.commands.setTextSelection({ from, to })
  const made = anchorFromSelection(editor.state)
  if (made === null) throw new Error('no anchor could be made')
  return made.anchor
}

/** The words an anchor points at in `editor` right now (or null). */
function wordsAt(editor: Editor, anchor: Anchor): string | null {
  const range = resolveAnchor(editor.state, anchor)
  return range === null ? null : editor.state.doc.textBetween(range.from, range.to, '|', '|')
}

describe('making an anchor from a selection', () => {
  it('captures the selected words, on one line', () => {
    const { a } = pair()
    write(a, 'Hello brave new world', 'A second paragraph')
    const { from, to } = { from: find(a, 'brave').from, to: find(a, 'second').to }
    a.commands.setTextSelection({ from, to })

    const made = anchorFromSelection(a.state)

    expect(made?.quote).toBe('brave new world A second')
  })

  it('cuts a long quote', () => {
    const { a } = pair()
    write(a, 'word '.repeat(200))
    a.commands.setTextSelection({ from: 1, to: 900 })
    expect(anchorFromSelection(a.state)?.quote).toHaveLength(300)
  })

  it('makes nothing from a caret, or from a selection with no words in it', () => {
    const { a } = pair()
    write(a, 'Hello')
    a.commands.setTextSelection(3)
    expect(anchorFromSelection(a.state)).toBeNull()

    a.commands.selectAll()
    a.commands.setContent({ type: 'doc', content: [{ type: 'paragraph' }, { type: 'horizontalRule' }] })
    a.commands.selectAll()
    expect(anchorFromSelection(a.state)).toBeNull()
  })

  it('produces plain JSON that survives being sent over the wire', () => {
    const { a } = pair()
    write(a, 'Hello brave new world')
    const anchor = anchorTo(a, 'brave')
    expect(JSON.parse(JSON.stringify(anchor))).toEqual(anchor)
  })

  it('is unavailable (and says so) for an editor that is not bound to a shared document', () => {
    const editor = new Editor({ extensions: createEditorExtensions(), content: '<p>Hello</p>' })
    editors.push(editor)
    editor.commands.selectAll()
    expect(anchorsAvailable(editor.state)).toBe(false)
    expect(anchorFromSelection(editor.state)).toBeNull()
  })
})

describe('finding the words again', () => {
  it('resolves to the same words in the same editor', () => {
    const { a } = pair()
    write(a, 'Hello brave new world')
    expect(wordsAt(a, anchorTo(a, 'brave new'))).toBe('brave new')
  })

  it('resolves to the same words in ANOTHER browser, which never saw the selection', () => {
    const { a, b } = pair()
    write(a, 'Hello brave new world', 'A second paragraph')
    const anchor = anchorTo(a, 'new world')

    expect(wordsAt(b, anchor)).toBe('new world')
  })

  it('spans paragraphs', () => {
    const { a, b } = pair()
    write(a, 'First paragraph', 'Second paragraph')
    const { from } = find(a, 'paragraph')
    const { to } = find(a, 'Second')
    a.commands.setTextSelection({ from, to })
    const anchor = anchorFromSelection(a.state)?.anchor as Anchor

    expect(wordsAt(b, anchor)).toBe('paragraph|Second')
  })

  it('works for the very first and the very last words of the document', () => {
    const { a, b } = pair()
    write(a, 'Alpha beta', 'gamma Omega')
    const first = anchorTo(a, 'Alpha')
    const last = anchorTo(a, 'Omega')

    expect(wordsAt(b, first)).toBe('Alpha')
    expect(wordsAt(b, last)).toBe('Omega')
  })
})

describe('following the words while the document changes', () => {
  it('moves with text typed BEFORE it, by anyone', () => {
    const { a, b } = pair()
    write(a, 'Hello brave new world')
    const anchor = anchorTo(a, 'brave new')

    b.commands.insertContentAt(1, 'A lot of new text. ')

    expect(wordsAt(a, anchor)).toBe('brave new')
    expect(wordsAt(b, anchor)).toBe('brave new')
  })

  it('is unmoved by text typed AFTER it', () => {
    const { a, b } = pair()
    write(a, 'Hello brave new world')
    const anchor = anchorTo(a, 'brave new')

    b.commands.insertContentAt(find(b, 'world').to, ' and more')

    expect(wordsAt(a, anchor)).toBe('brave new')
  })

  it('grows to include words typed INSIDE it', () => {
    const { a, b } = pair()
    write(a, 'Hello brave new world')
    const anchor = anchorTo(a, 'brave new')

    b.commands.insertContentAt(find(b, 'new').from, 'and ')

    expect(wordsAt(a, anchor)).toBe('brave and new')
  })

  it('does NOT swallow words typed just before its first character', () => {
    const { a, b } = pair()
    write(a, 'Hello brave new world')
    const anchor = anchorTo(a, 'brave new')

    b.commands.insertContentAt(find(b, 'brave').from, 'very ')

    expect(wordsAt(a, anchor)).toBe('brave new')
  })

  it('does NOT swallow words typed just after its last character', () => {
    const { a, b } = pair()
    write(a, 'Hello brave new world')
    const anchor = anchorTo(a, 'brave new')

    b.commands.insertContentAt(find(b, 'new').to, 'er')

    expect(wordsAt(a, anchor)).toBe('brave new')
  })

  it('shrinks when part of it is deleted', () => {
    const { a, b } = pair()
    write(a, 'Hello brave new world')
    const anchor = anchorTo(a, 'brave new')

    const { from, to } = find(b, 'brave ')
    b.commands.deleteRange({ from, to })

    expect(wordsAt(a, anchor)).toBe('new')
  })

  it('has no words left when all of them are deleted, and says so instead of guessing', () => {
    const { a, b } = pair()
    write(a, 'Hello brave new world')
    const anchor = anchorTo(a, 'brave new')

    b.commands.deleteRange(find(b, 'brave new'))

    expect(resolveAnchor(a.state, anchor)).toBeNull()
    expect(resolveAnchor(b.state, anchor)).toBeNull()
  })

  it('follows its words when the paragraph containing them is split AFTER them', () => {
    const { a, b } = pair()
    write(a, 'Hello brave new world')
    const anchor = anchorTo(a, 'brave new')

    a.commands.setTextSelection(find(a, 'brave new').to)
    a.commands.splitBlock()

    expect(wordsAt(a, anchor)).toBe('brave new')
    expect(wordsAt(b, anchor)).toBe('brave new')
  })

  it('is cut short when the paragraph is split INSIDE it (Yjs cannot split text: it re-creates the second half)', () => {
    const { a, b } = pair()
    write(a, 'Hello brave new world')
    const anchor = anchorTo(a, 'brave new')

    a.commands.setTextSelection(find(a, 'brave').to) // between "brave" and " new"
    a.commands.splitBlock()

    // This is the one structural edit the anchor cannot follow. Documented in ADR 0014.
    expect(wordsAt(a, anchor)).toBe('brave')
    expect(wordsAt(b, anchor)).toBe('brave')
  })

  it('follows its words when the paragraph is moved by deleting the one above it', () => {
    const { a, b } = pair()
    write(a, 'A first paragraph', 'The second paragraph has the target words')
    const anchor = anchorTo(a, 'target words')

    const { from } = find(b, 'A first paragraph')
    b.commands.deleteRange({ from: from - 1, to: find(b, 'A first paragraph').to + 1 })

    expect(wordsAt(a, anchor)).toBe('target words')
  })

  it('stays correct through many interleaved edits from two browsers', () => {
    const { a, b } = pair()
    write(a, 'one two three four five six seven')
    const anchor = anchorTo(a, 'three four five')

    for (let n = 0; n < 12; n += 1) {
      const target = n % 2 === 0 ? a : b
      target.commands.insertContentAt(1 + n, `<${n}>`)
      target.commands.insertContentAt(find(target, 'six').from, `[${n}]`)
    }

    // The words typed inside are part of it now; what matters is it starts at "three" and ends at "five".
    const words = wordsAt(a, anchor) ?? ''
    expect(words.startsWith('three')).toBe(true)
    expect(words.endsWith('five')).toBe(true)
    expect(wordsAt(b, anchor)).toBe(words)
  })
})

describe('anchors that are not what they should be', () => {
  it('point at nothing, and never throw', () => {
    const { a } = pair()
    write(a, 'Hello brave new world')
    const unknown = { item: { client: 4_000_000_000, clock: 99 }, assoc: 0 }
    const attempts: Anchor[] = [
      { start: unknown, end: unknown },
      { start: unknown, end: { item: { client: 1, clock: 1 } } },
      { start: { tname: 'no-such-field' }, end: { tname: 'no-such-field' } },
      { start: {}, end: {} },
    ]
    for (const anchor of attempts) expect(() => resolveAnchor(a.state, anchor)).not.toThrow()
    expect(resolveAnchor(a.state, attempts[0] as Anchor)).toBeNull()
  })
})

describe('finding a thread by its words when its anchor is lost', () => {
  /** The thread's quote is what was selected when it was made. */
  function thread(editor: Editor, words: string) {
    return { anchor: anchorTo(editor, words), quote: words }
  }
  const textOf = (editor: Editor, found: Range | null) =>
    found === null ? null : editor.state.doc.textBetween(found.from, found.to, '|', '|')

  it('uses the anchor, not the words, while the anchor still points somewhere', () => {
    const { a } = pair()
    write(a, 'Hello brave new world', 'brave new again')
    const made = thread(a, 'brave new')

    const located = locate(a.state, made)

    expect(located).toMatchObject({ approximate: false, from: find(a, 'brave new').from })
  })

  // Edits that make Yjs re-create the text (new identity), so the anchor is lost. Each is a very ordinary
  // thing for someone to do to a paragraph somebody has commented on.
  it.each([
    ['turning the paragraph into a heading', (e: Editor) => e.chain().setTextSelection(3).setHeading({ level: 2 }).run()],
    ['changing the heading level', (e: Editor) => e.chain().setTextSelection(3).setHeading({ level: 2 }).setHeading({ level: 4 }).run()],
    ['making it a bullet list', (e: Editor) => e.chain().setTextSelection(3).toggleBulletList().run()],
    ['making it a numbered list', (e: Editor) => e.chain().setTextSelection(3).toggleOrderedList().run()],
    ['putting it in a quote', (e: Editor) => e.chain().setTextSelection(3).toggleBlockquote().run()],
    ['pressing Enter before the words', (e: Editor) => e.chain().setTextSelection(7).splitBlock().run()],
    [
      'cutting the words and pasting them elsewhere',
      (e: Editor) => {
        e.commands.deleteRange({ from: 7, to: 16 })
        e.commands.insertContentAt(e.state.doc.content.size - 1, 'brave new')
      },
    ],
  ])('finds it again after %s, and says it is approximate', (_name, edit) => {
    const { a, b } = pair()
    write(a, 'Hello brave new world', 'A closing paragraph')
    const made = thread(a, 'brave new')

    edit(a)

    expect(resolveAnchor(b.state, made.anchor)).toBeNull() // the anchor really was lost...
    const located = locate(b.state, made)
    expect(located?.approximate).toBe(true) // ...and the words were found instead
    expect(textOf(b, located)).toBe('brave new')
  })

  it('does NOT guess when the same words appear in more than one place', () => {
    const { a, b } = pair()
    write(a, 'Hello brave new world', 'brave new again')
    const made = thread(a, 'brave new')

    a.chain().setTextSelection(3).setHeading({ level: 2 }).run() // loses the anchor of the first one

    expect(locate(b.state, made)).toBeNull()
  })

  it('does not find words that were really deleted', () => {
    const { a, b } = pair()
    write(a, 'Hello brave new world')
    const made = thread(a, 'brave new')

    a.commands.deleteRange(find(a, 'brave new'))

    expect(locate(b.state, made)).toBeNull()
  })

  it('stays quiet until the editor is ready: it never guesses from the words alone', () => {
    const editor = new Editor({ extensions: createEditorExtensions(), content: '<p>Hello brave new world</p>' })
    editors.push(editor)
    const hostile = { start: { item: { client: 1, clock: 1 } }, end: { item: { client: 1, clock: 9 } } }

    expect(locate(editor.state, { anchor: hostile, quote: 'brave new' })).toBeNull()
  })

  it('can find a thread whose anchor is garbage, by its words, without throwing', () => {
    const { a } = pair()
    write(a, 'Hello brave new world')
    const garbage: Anchor = { start: { item: { client: 4_000_000_000, clock: 1 } }, end: { item: { client: 4_000_000_000, clock: 5 } } }

    const located = locate(a.state, { anchor: garbage, quote: 'brave new' })

    expect(located?.approximate).toBe(true)
    expect(textOf(a, located)).toBe('brave new')
  })
})

describe('findQuote', () => {
  const doc = (...blocks: JSONContent[]): Node => {
    const editor = new Editor({ extensions: createEditorExtensions(), content: { type: 'doc', content: blocks } })
    editors.push(editor)
    return editor.state.doc
  }
  const text = (document: Node, found: Range | null) =>
    found === null ? null : document.textBetween(found.from, found.to, '|', '|')

  it('finds words that occur exactly once', () => {
    const d = doc(paragraph('Hello brave new world'))
    expect(text(d, findQuote(d, 'brave new'))).toBe('brave new')
  })

  it('finds them inside lists and quotes, and in a heading', () => {
    const d = doc(
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'A title' }] },
      { type: 'bulletList', content: [{ type: 'listItem', content: [paragraph('nested target words')] }] },
      { type: 'blockquote', content: [paragraph('quoted')] },
    )
    expect(text(d, findQuote(d, 'target words'))).toBe('target words')
    expect(text(d, findQuote(d, 'A title'))).toBe('A title')
    expect(text(d, findQuote(d, 'quoted'))).toBe('quoted')
  })

  it('refuses words that occur twice, even twice in one paragraph, or overlapping', () => {
    expect(findQuote(doc(paragraph('abc abc')), 'abc')).toBeNull()
    expect(findQuote(doc(paragraph('aaa')), 'aa')).toBeNull() // overlapping occurrences are still two
    expect(findQuote(doc(paragraph('one'), paragraph('one')), 'one')).toBeNull()
  })

  it('refuses words that are nowhere, and an empty quote', () => {
    const d = doc(paragraph('Hello'))
    expect(findQuote(d, 'goodbye')).toBeNull()
    expect(findQuote(d, '')).toBeNull()
  })

  it('does not match across two paragraphs (it would be a guess about where the break was)', () => {
    const d = doc(paragraph('first part'), paragraph('second part'))
    expect(findQuote(d, 'part second')).toBeNull()
    expect(findQuote(d, 'part part')).toBeNull()
  })

  it('is case-sensitive', () => {
    expect(findQuote(doc(paragraph('Hello')), 'hello')).toBeNull()
  })

  it('treats a line break inside a paragraph as one space, keeping every position right', () => {
    const d = doc({
      type: 'paragraph',
      content: [{ type: 'text', text: 'one' }, { type: 'hardBreak' }, { type: 'text', text: 'two three' }],
    })
    expect(text(d, findQuote(d, 'two three'))).toBe('two three')
    expect(text(d, findQuote(d, 'one two'))).toBe('one|two')
  })

  it('finds words that are formatted differently from each other', () => {
    const d = doc({
      type: 'paragraph',
      content: [
        { type: 'text', text: 'plain ' },
        { type: 'text', text: 'bold', marks: [{ type: 'bold' }] },
        { type: 'text', text: ' words' },
      ],
    })
    expect(text(d, findQuote(d, 'plain bold words'))).toBe('plain bold words')
  })

  it('handles characters outside the basic plane in the right places', () => {
    const d = doc(paragraph('emoji 😀 and 😀😀 here'), paragraph('target'))
    const found = findQuote(d, 'and 😀😀 here')
    expect(text(d, found)).toBe('and 😀😀 here')
  })
})
