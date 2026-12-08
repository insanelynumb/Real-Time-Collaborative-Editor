import { Extension, type Editor } from '@tiptap/core'
import type { Node } from '@tiptap/pm/model'
import { Plugin, PluginKey, type EditorState } from '@tiptap/pm/state'
import type { Mapping } from '@tiptap/pm/transform'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { ySyncPluginKey } from '@tiptap/y-tiptap'

import { anchorsAvailable, locate, type Located } from './anchors.ts'
import type { Anchor } from './schemas.ts'

/**
 * HIGHLIGHTS: paints the words each comment thread is about, and tells the page where they are.
 *
 * It is a ProseMirror plugin, not part of the document: nothing here is ever written to the shared
 * Yjs document, which is why it works for people who cannot edit (a commenter's connection is read-only
 * and the server would drop anything they wrote). It reads positions out of Yjs and draws decorations.
 *
 * Three ways the ranges are kept right, cheapest first:
 *   - A LOCAL edit: the ranges are carried through ProseMirror's own position mapping. Instant, and the
 *     highlight does not flicker while you type.
 *   - A REMOTE edit (another browser): every range is re-resolved from Yjs, which is exact.
 *   - Shortly after any local edit: re-resolved from Yjs too, because a structural change (turning a
 *     paragraph into a heading, say) can make the mapped positions wrong while Yjs knows better. This is
 *     the same approach the cursor plugin uses for other people's carets.
 */

export interface HighlightThread {
  id: string
  anchor: Anchor
  quote: string
}

/** Where one thread's words are right now, or `null` if they cannot be found. */
export type ThreadRanges = Record<string, Located | null>

/**
 * What the page needs to know about a thread, without positions:
 * `exact` = found through its anchor, `approximate` = found again by its words, `lost` = not found.
 * (While `ready` is false every thread reads `lost`, which really means "not known yet".)
 */
export type ThreadStatus = 'exact' | 'approximate' | 'lost'
export type ThreadStatuses = Record<string, ThreadStatus>

export interface Draft {
  anchor: Anchor
  quote: string
}

interface HighlightsState {
  threads: HighlightThread[]
  activeId: string | null
  draft: Draft | null
  ranges: ThreadRanges
  draftRange: Located | null
  /** Can positions be translated at all yet? Until then every range is `null`, which means "unknown". */
  ready: boolean
  decorations: DecorationSet
}

interface Meta {
  threads?: HighlightThread[]
  activeId?: string | null
  draft?: Draft | null
  recompute?: true
}

export interface CommentHighlightsOptions {
  /** A highlight in the text was clicked. */
  onThreadClick: (threadId: string) => void
  /**
   * A thread was found, lost, or found only approximately, or readiness changed. Called when a STATUS
   * changes, not when words merely move, so typing does not wake the page on every keystroke.
   */
  onStatus: (statuses: ThreadStatuses, ready: boolean) => void
}

export const commentHighlightsKey = new PluginKey<HighlightsState>('comment-highlights')

/**
 * The class that marks the words of one thread. A class (not an attribute) because ProseMirror merges
 * `class` where decorations overlap, so two threads over the same words both stay findable; any other
 * attribute is single-valued and one thread would lose. Thread ids are UUIDs (checked by the zod schema).
 */
export const threadClass = (threadId: string): string => `comment-thread-${threadId}`

/** How long after the last local edit the ranges are re-resolved from Yjs. */
export const RECOMPUTE_DELAY_MS = 150

function resolveAll(state: EditorState, threads: HighlightThread[], draft: Draft | null) {
  const ranges: ThreadRanges = {}
  for (const thread of threads) ranges[thread.id] = locate(state, thread)
  return { ranges, draftRange: draft === null ? null : locate(state, draft), ready: anchorsAvailable(state) }
}

function mapLocated(range: Located | null, mapping: Mapping): Located | null {
  if (range === null) return null
  // Text typed exactly at an edge stays outside the highlight; text typed inside joins it.
  const from = mapping.map(range.from, 1)
  const to = mapping.map(range.to, -1)
  return to > from ? { from, to, approximate: range.approximate } : null
}

function buildDecorations(doc: Node, state: Pick<HighlightsState, 'threads' | 'activeId' | 'ranges' | 'draftRange'>) {
  const decorations: Decoration[] = []
  for (const thread of state.threads) {
    const range = state.ranges[thread.id]
    if (range === null || range === undefined) continue
    const active = thread.id === state.activeId
    decorations.push(
      Decoration.inline(
        range.from,
        range.to,
        {
          class: `${active ? 'comment-highlight comment-highlight-active' : 'comment-highlight'} ${threadClass(thread.id)}`,
        },
        { inclusiveStart: false, inclusiveEnd: false },
      ),
    )
  }
  if (state.draftRange !== null) {
    decorations.push(
      Decoration.inline(state.draftRange.from, state.draftRange.to, { class: 'comment-draft' }, { inclusiveStart: false, inclusiveEnd: false }),
    )
  }
  return DecorationSet.create(doc, decorations)
}

function statusesOf(ranges: ThreadRanges): ThreadStatuses {
  const statuses: ThreadStatuses = {}
  for (const [id, range] of Object.entries(ranges)) {
    statuses[id] = range === null ? 'lost' : range.approximate ? 'approximate' : 'exact'
  }
  return statuses
}

const sameStatuses = (a: ThreadStatuses, b: ThreadStatuses): boolean => {
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key])
}

/** Of the threads a clicked piece of text belongs to, the one with the narrowest range (the most specific). */
function threadAt(state: HighlightsState, element: Element): string | null {
  let best: { id: string; size: number } | null = null
  for (const thread of state.threads) {
    const range = state.ranges[thread.id]
    if (range === null || range === undefined || !element.classList.contains(threadClass(thread.id))) continue
    const size = range.to - range.from
    if (best === null || size < best.size) best = { id: thread.id, size }
  }
  return best?.id ?? null
}

export const CommentHighlights = Extension.create<CommentHighlightsOptions>({
  name: 'commentHighlights',

  // Runs AFTER the Collaboration extension (priority 100). Translating a position needs the Yjs sync
  // plugin's state, and ProseMirror only shows a plugin the state of plugins that ran before it.
  priority: 50,

  addOptions() {
    return { onThreadClick: () => undefined, onStatus: () => undefined }
  },

  addProseMirrorPlugins() {
    const options = this.options

    return [
      new Plugin<HighlightsState>({
        key: commentHighlightsKey,

        state: {
          init: (_config, state) => ({
            threads: [],
            activeId: null,
            draft: null,
            ranges: {},
            draftRange: null,
            ready: anchorsAvailable(state),
            decorations: DecorationSet.empty,
          }),

          apply(transaction, previous, _old, next) {
            const meta = transaction.getMeta(commentHighlightsKey) as Meta | undefined
            let current = previous
            if (meta?.threads !== undefined) current = { ...current, threads: meta.threads }
            if (meta?.activeId !== undefined) current = { ...current, activeId: meta.activeId }
            if (meta?.draft !== undefined) current = { ...current, draft: meta.draft }

            // Read from the transaction itself, not from the sync plugin's state, so this does not
            // depend on which plugin ran first.
            const remote = (transaction.getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean } | undefined)?.isChangeOrigin === true
            const resolveNow =
              meta?.threads !== undefined || meta?.draft !== undefined || meta?.recompute === true || remote

            if (resolveNow) {
              current = { ...current, ...resolveAll(next, current.threads, current.draft) }
            } else if (transaction.docChanged) {
              const ranges: ThreadRanges = {}
              for (const [id, range] of Object.entries(current.ranges)) ranges[id] = mapLocated(range, transaction.mapping)
              current = { ...current, ranges, draftRange: mapLocated(current.draftRange, transaction.mapping) }
            }

            const changed =
              current !== previous || transaction.docChanged // positions moved even if nothing else did
            return changed ? { ...current, decorations: buildDecorations(next.doc, current) } : previous
          },
        },

        props: {
          decorations: (state) => commentHighlightsKey.getState(state)?.decorations ?? DecorationSet.empty,

          handleDOMEvents: {
            click: (view, event) => {
              // A drag that ends over a highlight is a selection, not a click on the comment.
              if (!view.state.selection.empty) return false
              const target = event.target instanceof Element ? event.target.closest('.comment-highlight') : null
              const state = commentHighlightsKey.getState(view.state)
              const id = target === null || state === undefined ? null : threadAt(state, target)
              if (id !== null) options.onThreadClick(id)
              return false // never swallow the click: the caret still lands where it was clicked
            },
          },
        },

        view: () => {
          let lastStatuses: ThreadStatuses | undefined
          let lastReady: boolean | undefined
          let timer: ReturnType<typeof setTimeout> | undefined

          return {
            update(updated, previousState) {
              const current = commentHighlightsKey.getState(updated.state)
              if (current === undefined) return

              // Tell the page when a STATUS changed, not when words merely moved.
              const statuses = statusesOf(current.ranges)
              if (lastStatuses === undefined || current.ready !== lastReady || !sameStatuses(statuses, lastStatuses)) {
                options.onStatus(statuses, current.ready)
              }
              lastStatuses = statuses
              lastReady = current.ready

              // After a local edit, check the ranges against Yjs once typing pauses.
              const localEdit =
                updated.state.doc !== previousState.doc && ySyncPluginKey.getState(updated.state)?.isChangeOrigin !== true
              if (localEdit && (current.threads.length > 0 || current.draft !== null)) {
                clearTimeout(timer)
                timer = setTimeout(() => {
                  if (!updated.isDestroyed) {
                    updated.dispatch(
                      updated.state.tr.setMeta(commentHighlightsKey, { recompute: true } satisfies Meta).setMeta('addToHistory', false),
                    )
                  }
                }, RECOMPUTE_DELAY_MS)
              }
            },
            destroy() {
              clearTimeout(timer)
            },
          }
        },
      }),
    ]
  },
})

/** Change what is highlighted. Nothing is written to the document: this is a meta-only transaction. */
export function setCommentState(editor: Editor, patch: Meta): void {
  if (editor.isDestroyed) return
  editor.view.dispatch(editor.state.tr.setMeta(commentHighlightsKey, patch).setMeta('addToHistory', false))
}

export function readCommentState(editor: Editor): { ranges: ThreadRanges; ready: boolean } {
  const state = commentHighlightsKey.getState(editor.state)
  return { ranges: state?.ranges ?? {}, ready: state?.ready ?? false }
}

/** Bring a thread's words into view. Does nothing if they cannot be found. */
export function scrollToThread(editor: Editor, threadId: string): void {
  const range = readCommentState(editor).ranges[threadId]
  if (range === null || range === undefined || editor.isDestroyed) return
  const { node } = editor.view.domAtPos(range.from)
  const element = node instanceof Element ? node : node.parentElement
  // jsdom has no layout and no scrollIntoView; a real browser does.
  if (typeof element?.scrollIntoView === 'function') element.scrollIntoView({ block: 'center', behavior: 'smooth' })
}
