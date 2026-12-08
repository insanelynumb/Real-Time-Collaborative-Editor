import type { Node } from '@tiptap/pm/model'
import type { EditorState } from '@tiptap/pm/state'
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey } from '@tiptap/y-tiptap'
import * as Y from 'yjs'

import type { Anchor, RelativePositionJson } from './schemas.ts'

/**
 * ANCHORS: how a comment stays attached to the words it is about.
 *
 * A position in the editor is a NUMBER ("character 120"), and the number goes stale the moment anyone
 * types before it. A Yjs relative position instead points at a particular character that was typed
 * (or at the gap beside it) and is resolved to a number only when needed, so it follows that character
 * wherever other people's edits push it, including edits from other browsers, which all agree on what
 * "that character" is. That is what lets one person's comment highlight the right words on everyone's
 * screen.
 *
 * What it cannot do is survive its words being deleted: then the two ends meet and the comment has
 * nothing left to point at ("orphaned"). It stays in the panel, with the words it was about.
 */

/** Is the editor bound to a Yjs document and ready to translate positions? */
interface MappableState {
  doc: Y.Doc
  type: Y.XmlFragment
  mapping: Parameters<typeof absolutePositionToRelativePosition>[2]
}

function mappable(state: EditorState): MappableState | null {
  const ystate = ySyncPluginKey.getState(state)
  if (!ystate?.binding || ystate.binding.invalidContentError !== null) return null
  // While a snapshot is being rendered, or before the first render has paired nodes with Yjs types,
  // the translation would be wrong. Better to say "not ready" than to highlight the wrong words.
  if (ystate.snapshot != null || ystate.prevSnapshot != null || ystate.binding.mapping.size === 0) return null
  return { doc: ystate.doc, type: ystate.type, mapping: ystate.binding.mapping }
}

/** True when `anchorFromSelection` and `resolveAnchor` can work at all right now. */
export function anchorsAvailable(state: EditorState): boolean {
  return mappable(state) !== null
}

/** The same spot, hanging on the other side (see RelativePosition.assoc in Yjs). */
function reassociate(position: Y.RelativePosition, doc: Y.Doc, assoc: number): Y.RelativePosition {
  const absolute = Y.createAbsolutePositionFromRelativePosition(position, doc)
  return absolute === null ? position : Y.createRelativePositionFromTypeIndex(absolute.type, absolute.index, assoc)
}

/** What Yjs gives us has class instances inside (ids); the API wants plain JSON. */
function toPlain(position: Y.RelativePosition): RelativePositionJson {
  return JSON.parse(JSON.stringify(Y.relativePositionToJSON(position))) as RelativePositionJson
}

export const MAX_CLIENT_QUOTE_CHARS = 300

export interface SelectionAnchor {
  anchor: Anchor
  /** The selected words on one line, cut to a reasonable length. */
  quote: string
}

/**
 * An anchor for what is selected now, or `null` if nothing (or nothing with words in it) is selected,
 * or the editor is not ready.
 *
 * The START hangs on the character to its right and the END on the character to its left, so text
 * typed just outside either edge stays OUTSIDE the highlight, and text typed inside it joins it.
 * (Yjs's own conversion hangs both ends to the left, which would pull words typed right before the
 * highlighted ones into it.)
 */
export function anchorFromSelection(state: EditorState): SelectionAnchor | null {
  const { from, to, empty } = state.selection
  const target = mappable(state)
  if (empty || target === null) return null

  const quote = state.doc.textBetween(from, to, ' ', ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_CLIENT_QUOTE_CHARS)
  if (quote === '') return null

  try {
    const start = reassociate(absolutePositionToRelativePosition(from, target.type, target.mapping), target.doc, 0)
    const end = absolutePositionToRelativePosition(to, target.type, target.mapping)
    return { anchor: { start: toPlain(start), end: toPlain(end) }, quote }
  } catch {
    return null
  }
}

export interface Range {
  from: number
  to: number
}

function resolveOne(target: MappableState, position: RelativePositionJson): number | null {
  try {
    const relative = Y.createRelativePositionFromJSON(position)
    return relativePositionToAbsolutePosition(target.doc, target.type, relative, target.mapping)
  } catch {
    return null // a malformed position: nothing to point at
  }
}

/**
 * Where the anchored words are now, as a range of editor positions.
 *
 * `null` means "no words": the position could not be found, or both ends have met because the words were
 * deleted. A hostile or damaged anchor lands here too, and never throws or highlights anything.
 */
export function resolveAnchor(state: EditorState, anchor: Anchor): Range | null {
  const target = mappable(state)
  if (target === null) return null

  const start = resolveOne(target, anchor.start)
  const end = resolveOne(target, anchor.end)
  if (start === null || end === null) return null

  const limit = state.doc.content.size
  const from = Math.max(0, Math.min(Math.min(start, end), limit))
  const to = Math.max(0, Math.min(Math.max(start, end), limit))
  return to > from ? { from, to } : null
}

/**
 * Find `quote` in the document, but only if it is UNAMBIGUOUS: exactly one place, entirely inside one
 * block of text. Two places would be a guess, and a comment highlighted on the wrong words is worse
 * than a comment that says "I lost my place".
 *
 * Every whitespace character is treated as a plain space, one for one, so a position in the text is a
 * position in the document (inside a block each character and each inline leaf is one position wide).
 */
export function findQuote(doc: Node, quote: string): Range | null {
  if (quote === '') return null
  let found: Range | null = null
  let count = 0

  doc.descendants((node, pos) => {
    if (count > 1) return false
    if (!node.isTextblock) return true // keep looking inside containers (lists, quotes)
    const text = node.textBetween(0, node.content.size, undefined, ' ').replace(/\s/g, ' ')
    for (let index = text.indexOf(quote); index !== -1; index = text.indexOf(quote, index + 1)) {
      count += 1
      found = { from: pos + 1 + index, to: pos + 1 + index + quote.length }
    }
    return false // a block of text holds no further blocks
  })

  return count === 1 ? found : null
}

export interface Located extends Range {
  /**
   * `false`: where the comment's own anchor points. `true`: that anchor was lost (the words were moved
   * by an edit Yjs cannot follow, such as turning the paragraph into a heading) and this is where the
   * quoted words were found instead.
   */
  approximate: boolean
}

/**
 * Where a thread's words are: by its anchor if that still points somewhere, else by finding its quote.
 * `null` means the words are gone (or cannot be told apart from other words), and the thread is shown as
 * having lost its place.
 */
export function locate(state: EditorState, thread: { anchor: Anchor; quote: string }): Located | null {
  const anchored = resolveAnchor(state, thread.anchor)
  if (anchored !== null) return { ...anchored, approximate: false }
  if (!anchorsAvailable(state)) return null // not ready: do not guess from the quote either
  const quoted = findQuote(state.doc, thread.quote)
  return quoted === null ? null : { ...quoted, approximate: true }
}
