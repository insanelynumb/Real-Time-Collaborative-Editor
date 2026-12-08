import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'

import { z } from '../api/zod.ts'
import * as endpoints from './endpoints.ts'
import type { Anchor, Thread } from './schemas.ts'

export const commentKeys = {
  threads: (documentId: string) => ['comments', documentId] as const,
}

/** Every thread on the document, open and resolved. Only asked for when `enabled`: see canUseComments. */
export function useThreads(documentId: string, enabled: boolean) {
  return useQuery({
    queryKey: commentKeys.threads(documentId),
    queryFn: () => endpoints.listThreads(documentId),
    enabled,
    refetchOnReconnect: true,
  })
}

/** Put one thread, as the server just returned it, into the cached list (replacing it, or adding it). */
function useStoreThread(documentId: string) {
  const queryClient = useQueryClient()
  return (thread: Thread) =>
    queryClient.setQueryData<Thread[]>(commentKeys.threads(documentId), (list) =>
      list === undefined
        ? list
        : list.some((existing) => existing.id === thread.id)
          ? list.map((existing) => (existing.id === thread.id ? thread : existing))
          : [...list, thread],
    )
}

/** Ask for the list again: the right answer after a delete, where the reply says nothing about what is left. */
function useReload(documentId: string) {
  const queryClient = useQueryClient()
  return () => queryClient.invalidateQueries({ queryKey: commentKeys.threads(documentId) })
}

export function useCreateThread(documentId: string, onCreated?: (thread: Thread) => void) {
  const store = useStoreThread(documentId)
  return useMutation({
    mutationFn: (input: { anchor: Anchor; quote: string; body: string }) => endpoints.createThread(documentId, input),
    // Here, not on each `mutate` call: a call's own callbacks are skipped if the panel is closed while the
    // request is in flight, which would leave the finished draft on screen to be sent a second time.
    onSuccess: (thread) => {
      store(thread)
      onCreated?.(thread)
    },
  })
}

export function useReply(documentId: string, threadId: string) {
  const store = useStoreThread(documentId)
  return useMutation({
    mutationFn: (body: string) => endpoints.replyToThread(documentId, threadId, body),
    onSuccess: store,
  })
}

export function useResolve(documentId: string, threadId: string) {
  const store = useStoreThread(documentId)
  return useMutation({
    mutationFn: (resolved: boolean) => endpoints.setResolved(documentId, threadId, resolved),
    onSuccess: store,
  })
}

export function useEditComment(documentId: string, threadId: string, commentId: string) {
  const store = useStoreThread(documentId)
  return useMutation({
    mutationFn: (body: string) => endpoints.editComment(documentId, threadId, commentId, body),
    onSuccess: store,
  })
}

export function useDeleteComment(documentId: string, threadId: string, commentId: string) {
  const reload = useReload(documentId)
  return useMutation({
    mutationFn: () => endpoints.deleteComment(documentId, threadId, commentId),
    onSuccess: reload,
  })
}

export function useDeleteThread(documentId: string, threadId: string) {
  const reload = useReload(documentId)
  return useMutation({
    mutationFn: () => endpoints.deleteThread(documentId, threadId),
    onSuccess: reload,
  })
}

// --- Hearing that something changed -------------------------------------------------------------

/** The only message the server sends about comments. It carries no content: it only says "ask again". */
const changedSchema = z.object({ type: z.literal('comments.changed') })

export interface CommentsTransport {
  on(event: 'stateless', listener: (data: { payload: string }) => void): unknown
  off(event: 'stateless', listener: (data: { payload: string }) => void): unknown
}

/** After a notice, wait this long before asking, so a burst of changes becomes one request. */
export const REFRESH_DELAY_MS = 250

/**
 * Keep the list fresh without polling. The server tells everyone who may see comments, over the document's
 * connection, that something changed; this asks the API for the new list (the API, not the message, decides what
 * this person may see). A connection that was down missed any notices sent meanwhile, so coming back asks too.
 */
export function useCommentsLiveRefresh(
  provider: CommentsTransport | null,
  documentId: string,
  enabled: boolean,
  connected: boolean,
): void {
  const queryClient = useQueryClient()

  useEffect(() => {
    if (!enabled || provider === null) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const onStateless = ({ payload }: { payload: string }) => {
      let raw: unknown
      try {
        raw = JSON.parse(payload)
      } catch {
        return
      }
      if (!changedSchema.safeParse(raw).success) return
      clearTimeout(timer)
      timer = setTimeout(
        () => void queryClient.invalidateQueries({ queryKey: commentKeys.threads(documentId) }),
        REFRESH_DELAY_MS,
      )
    }
    provider.on('stateless', onStateless)
    return () => {
      provider.off('stateless', onStateless)
      clearTimeout(timer)
    }
  }, [provider, documentId, enabled, queryClient])

  const wasConnected = useRef(connected)
  useEffect(() => {
    if (enabled && connected && !wasConnected.current) {
      void queryClient.invalidateQueries({ queryKey: commentKeys.threads(documentId) })
    }
    wasConnected.current = connected
  }, [connected, enabled, documentId, queryClient])
}
