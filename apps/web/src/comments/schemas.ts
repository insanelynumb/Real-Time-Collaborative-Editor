import { z } from '../api/zod.ts'

/**
 * The contract with the comments API, checked at runtime like every other response.
 *
 * An anchor names a stretch of text with two Yjs relative positions. The server validated their shape,
 * but they are still untrusted input here: they come from whoever created the comment, and they steer
 * what gets highlighted, so they are checked again before they get near the editor.
 */

const idSchema = z.object({
  client: z.number().int().nonnegative(),
  clock: z.number().int().nonnegative(),
})

export const relativePositionSchema = z.object({
  type: idSchema.nullish(),
  tname: z.string().min(1).max(100).nullish(),
  item: idSchema.nullish(),
  assoc: z.number().int().min(-1).max(0).optional(),
})
export type RelativePositionJson = z.infer<typeof relativePositionSchema>

export const anchorSchema = z.object({
  start: relativePositionSchema,
  end: relativePositionSchema,
})
export type Anchor = z.infer<typeof anchorSchema>

export const commentSchema = z.object({
  id: z.uuid(),
  author_name: z.string().max(200).nullable(),
  mine: z.boolean(),
  body: z.string().max(4_000),
  created_at: z.iso.datetime({ offset: true }),
  edited_at: z.iso.datetime({ offset: true }).nullable(),
})
export type Comment = z.infer<typeof commentSchema>

export const threadSchema = z.object({
  id: z.uuid(),
  anchor: anchorSchema,
  quote: z.string().max(400),
  mine: z.boolean(),
  created_at: z.iso.datetime({ offset: true }),
  resolved: z.boolean(),
  resolved_at: z.iso.datetime({ offset: true }).nullable(),
  resolved_by_name: z.string().max(200).nullable(),
  comments: z.array(commentSchema).max(100),
})
export type Thread = z.infer<typeof threadSchema>
export const threadListSchema = z.array(threadSchema).max(500)

/** The limits the server enforces, repeated here only so the form can stop a person before the server has to. */
export const MAX_BODY_CHARS = 2_000
