import type { JSONContent } from '@tiptap/core'

import { z } from '../api/zod.ts'

/**
 * The client's side of the version-history protocol (see apps/sync/src/versions.ts and ADR 0012).
 *
 * Everything that arrives is validated before use. The server is ours and trusted, but these values
 * end up on screen (a version's name and author were typed by people) and in a document view, and a
 * client that believed whatever it was sent would turn one server bug into a broken or unsafe page.
 */

export const versionSchema = z.object({
  id: z.uuid(),
  kind: z.enum(['auto', 'named', 'before-restore']),
  label: z.string().max(200).nullable(),
  capturedAt: z.iso.datetime(),
  author: z.string().max(200).nullable(),
  bytes: z.number().int().nonnegative(),
})
export type Version = z.infer<typeof versionSchema>

/** Why a request failed. The first group is what the server says; the last three are decided here. */
export const HISTORY_ERROR_CODES = [
  'bad-request',
  'forbidden',
  'not-found',
  'too-many-requests',
  'limit-reached',
  'busy',
  'too-large',
  'corrupt',
  'unavailable',
  'offline',
  'timeout',
  'invalid-response',
] as const
export type HistoryErrorCode = (typeof HISTORY_ERROR_CODES)[number]

const contentSchema = z.looseObject({ type: z.literal('doc') })

const answerSchema = z.discriminatedUnion('op', [
  z.object({
    type: z.literal('versions.ok'),
    id: z.string(),
    op: z.literal('list'),
    data: z.object({ versions: z.array(versionSchema).max(5_000) }),
  }),
  z.object({
    type: z.literal('versions.ok'),
    id: z.string(),
    op: z.literal('get'),
    data: z.object({ version: versionSchema, content: contentSchema }),
  }),
  z.object({
    type: z.literal('versions.ok'),
    id: z.string(),
    op: z.literal('create'),
    data: z.object({ version: versionSchema }),
  }),
  z.object({
    type: z.literal('versions.ok'),
    id: z.string(),
    op: z.literal('restore'),
    data: z.object({ restored: versionSchema, safety: versionSchema.nullable() }),
  }),
  z.object({
    type: z.literal('versions.ok'),
    id: z.string(),
    op: z.literal('delete'),
    data: z.object({ id: z.uuid() }),
  }),
])

const errorSchema = z.object({
  type: z.literal('versions.error'),
  id: z.string().nullable(),
  code: z.enum(HISTORY_ERROR_CODES),
  message: z.string().max(500),
})

const noticeSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('versions.changed') }),
  z.object({ type: z.literal('document.restored'), by: z.string().max(200), capturedAt: z.iso.datetime() }),
])

export type Answer = z.infer<typeof answerSchema>
export type AnswerFor<Op extends Answer['op']> = Extract<Answer, { op: Op }>['data']
export type Notice = z.infer<typeof noticeSchema>

export type Incoming =
  | { kind: 'answer'; id: string; answer: Answer }
  | { kind: 'error'; id: string | null; code: HistoryErrorCode; message: string }
  | { kind: 'notice'; notice: Notice }

/** What a stateless message is, or `null` if it is not about history (presence shares the channel). */
export function parseIncoming(payload: string): Incoming | null {
  let raw: unknown
  try {
    raw = JSON.parse(payload)
  } catch {
    return null
  }
  const type = typeof raw === 'object' && raw !== null ? (raw as { type?: unknown }).type : undefined
  if (typeof type !== 'string') return null

  if (type === 'versions.ok') {
    const parsed = answerSchema.safeParse(raw)
    if (!parsed.success) {
      // Ours, but not shaped as promised: answer the waiting request with a failure, not with silence.
      const id = (raw as { id?: unknown }).id
      return typeof id === 'string'
        ? { kind: 'error', id, code: 'invalid-response', message: 'The server sent an answer this version of the app cannot read.' }
        : null
    }
    return { kind: 'answer', id: parsed.data.id, answer: parsed.data }
  }
  if (type === 'versions.error') {
    const parsed = errorSchema.safeParse(raw)
    return parsed.success ? { kind: 'error', id: parsed.data.id, code: parsed.data.code, message: parsed.data.message } : null
  }
  if (type === 'versions.changed' || type === 'document.restored') {
    const parsed = noticeSchema.safeParse(raw)
    return parsed.success ? { kind: 'notice', notice: parsed.data } : null
  }
  return null
}

/** The server checked this against the editor's schema; the editor checks it again when it loads it. */
export function asContent(content: z.infer<typeof contentSchema>): JSONContent {
  return content
}
