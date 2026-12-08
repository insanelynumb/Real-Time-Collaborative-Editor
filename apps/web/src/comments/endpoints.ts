import { api } from '../api/client.ts'
import { threadListSchema, threadSchema, type Anchor } from './schemas.ts'

/** One function per comments API call. Every write answers with the whole thread as it now stands. */

const id = encodeURIComponent
const threadsOf = (documentId: string) => `/documents/${id(documentId)}/threads`

export const listThreads = (documentId: string) => api.get(threadsOf(documentId), threadListSchema)

export const createThread = (documentId: string, body: { anchor: Anchor; quote: string; body: string }) =>
  api.post(threadsOf(documentId), body, threadSchema)

export const replyToThread = (documentId: string, threadId: string, body: string) =>
  api.post(`${threadsOf(documentId)}/${id(threadId)}/comments`, { body }, threadSchema)

export const setResolved = (documentId: string, threadId: string, resolved: boolean) =>
  api.patch(`${threadsOf(documentId)}/${id(threadId)}`, { resolved }, threadSchema)

export const editComment = (documentId: string, threadId: string, commentId: string, body: string) =>
  api.patch(`${threadsOf(documentId)}/${id(threadId)}/comments/${id(commentId)}`, { body }, threadSchema)

export const deleteComment = (documentId: string, threadId: string, commentId: string) =>
  api.delete(`${threadsOf(documentId)}/${id(threadId)}/comments/${id(commentId)}`)

export const deleteThread = (documentId: string, threadId: string) =>
  api.delete(`${threadsOf(documentId)}/${id(threadId)}`)
