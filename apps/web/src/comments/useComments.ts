import type { Editor } from '@tiptap/core'
import { useEditorState } from '@tiptap/react'
import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { anchorFromSelection, anchorsAvailable } from './anchors.ts'
import { commentKeys, useCommentsLiveRefresh, useThreads, type CommentsTransport } from './hooks.ts'
import { scrollToThread, setCommentState, type CommentHighlightsOptions, type Draft, type ThreadStatuses } from './highlights.ts'
import type { Thread } from './schemas.ts'

/** What the extension inside the editor calls back with. Stable for the life of the page. */
export type EditorCallbacks = CommentHighlightsOptions

export type StartNotice = 'nothing-selected' | 'not-ready'

export interface CommentsController {
  /** Threads on the document (`undefined` until loaded, or when this person may not see comments). */
  threads: Thread[] | undefined
  loading: boolean
  error: unknown
  reload: () => void
  /** Threads still open: the number on the header button. */
  openCount: number
  /** Where each highlighted thread's words were found, and whether the editor could tell yet. */
  statuses: ThreadStatuses
  ready: boolean
  activeId: string | null
  /** Select a thread from the panel: highlight it and bring its words into view. */
  focusThread: (threadId: string) => void
  draft: Draft | null
  /** Is anything selected in the document right now? */
  hasSelection: boolean
  /** Turn the current selection into a draft comment. Returns false (and says why in `notice`) if it cannot. */
  startDraft: () => boolean
  notice: StartNotice | null
  cancelDraft: () => void
  /** The server accepted the draft as a new thread. */
  finishDraft: (thread: Thread) => void
  editorCallbacks: EditorCallbacks
}

interface Options {
  documentId: string
  editor: Editor | null
  provider: CommentsTransport | null
  /** Is the connection up? Coming back up asks for the list again. */
  connected: boolean
  /** May this person see comments at all? (canUseComments.) While false nothing is asked, shown or kept. */
  enabled: boolean
  /** A highlight in the text was clicked, so the page can make the panel visible. */
  onReveal: () => void
}

/**
 * Everything the page needs to run comments, in one place: the list from the API (kept fresh), what the
 * editor highlights, which thread is active, and the comment being drafted.
 *
 * When `enabled` turns false (the person was demoted to viewer, or signed out) the list is thrown away and
 * the editor's highlights are cleared: comments are for those who may see them, and nothing lingers.
 */
export function useComments({ documentId, editor, provider, connected, enabled, onReveal }: Options): CommentsController {
  const queryClient = useQueryClient()
  const query = useThreads(documentId, enabled)
  useCommentsLiveRefresh(provider, documentId, enabled, connected)

  const [activeId, setActiveId] = useState<string | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [notice, setNotice] = useState<StartNotice | null>(null)
  const [located, setLocated] = useState<{ statuses: ThreadStatuses; ready: boolean }>({ statuses: {}, ready: false })

  const threads = enabled ? query.data : undefined

  // Access went away (a demotion, a sign-out): forget the half-written draft and the active thread too, so
  // none of it comes back if access does. (State set while rendering takes effect before anything is shown.)
  if (!enabled && (draft !== null || activeId !== null || notice !== null)) {
    setDraft(null)
    setActiveId(null)
    setNotice(null)
  }

  useEffect(() => {
    if (!enabled) queryClient.removeQueries({ queryKey: commentKeys.threads(documentId) })
  }, [enabled, documentId, queryClient])

  // --- What the editor paints ---------------------------------------------------------------
  // Open threads are highlighted. A resolved thread is not, unless it is the one being looked at.
  const activeResolvedId = threads?.find((thread) => thread.id === activeId)?.resolved === true ? activeId : null
  const highlighted = useMemo(
    () =>
      (threads ?? [])
        .filter((thread) => !thread.resolved || thread.id === activeResolvedId)
        .map((thread) => ({ id: thread.id, anchor: thread.anchor, quote: thread.quote })),
    [threads, activeResolvedId],
  )
  useEffect(() => {
    if (editor !== null) setCommentState(editor, { threads: highlighted })
  }, [editor, highlighted])
  useEffect(() => {
    if (editor !== null) setCommentState(editor, { activeId })
  }, [editor, activeId])
  useEffect(() => {
    if (editor !== null) setCommentState(editor, { draft })
  }, [editor, draft])

  // Declared after the effects above, so by the time it runs the thread's words have been painted.
  const pendingScroll = useRef<string | null>(null)
  useEffect(() => {
    if (editor !== null && pendingScroll.current !== null && pendingScroll.current === activeId) {
      scrollToThread(editor, pendingScroll.current)
      pendingScroll.current = null
    }
  }, [editor, activeId, highlighted])

  // --- Callbacks the editor holds -----------------------------------------------------------
  const reveal = useRef(onReveal)
  useEffect(() => {
    reveal.current = onReveal
  }, [onReveal])
  const editorCallbacks = useMemo<EditorCallbacks>(
    () => ({
      onThreadClick: (threadId) => {
        setActiveId(threadId)
        reveal.current()
      },
      onStatus: (statuses, ready) => setLocated({ statuses, ready }),
    }),
    [],
  )

  // --- Actions ----------------------------------------------------------------------------------
  // `useEditorState` answers `null` while there is no editor yet.
  const hasSelection =
    useEditorState({
      editor,
      selector: ({ editor: current }) => current !== null && !current.isDestroyed && !current.state.selection.empty,
    }) === true

  const startDraft = useCallback((): boolean => {
    if (editor === null) {
      setNotice('not-ready')
      return false
    }
    const made = anchorFromSelection(editor.state)
    if (made === null) {
      setNotice(anchorsAvailable(editor.state) ? 'nothing-selected' : 'not-ready')
      return false
    }
    setNotice(null)
    setDraft(made)
    setActiveId(null)
    return true
  }, [editor])

  const cancelDraft = useCallback(() => {
    setDraft(null)
    setNotice(null)
  }, [])

  const finishDraft = useCallback((thread: Thread) => {
    setDraft(null)
    setNotice(null)
    setActiveId(thread.id)
  }, [])

  const focusThread = useCallback(
    (threadId: string) => {
      if (editor === null) {
        setActiveId(threadId)
        return
      }
      if (threadId === activeId) {
        scrollToThread(editor, threadId)
        return
      }
      // A resolved thread is only highlighted once it is active, so its words exist after the next render.
      pendingScroll.current = threadId
      setActiveId(threadId)
    },
    [editor, activeId],
  )

  return {
    threads,
    loading: enabled && query.isPending,
    error: enabled ? query.error : null,
    reload: () => void query.refetch(),
    openCount: threads?.filter((thread) => !thread.resolved).length ?? 0,
    statuses: located.statuses,
    ready: located.ready,
    activeId,
    focusThread,
    draft,
    hasSelection,
    startDraft,
    notice,
    cancelDraft,
    finishDraft,
    editorCallbacks,
  }
}
