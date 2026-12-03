import { z } from './zod.ts'

/**
 * The contract with the Django API, checked at RUNTIME. TypeScript types only exist at build time;
 * if the server ever changes a field, a schema here fails loudly at the boundary instead of
 * letting `undefined` flow into the UI and break somewhere unrelated.
 */

export const ROLES = ['viewer', 'commenter', 'editor', 'owner'] as const
export const roleSchema = z.enum(ROLES)
export type Role = z.infer<typeof roleSchema>

/** Roles that can be granted to a person. The owner is always exactly one person: the creator. */
export const MEMBER_ROLES = ['viewer', 'commenter', 'editor'] as const
export const memberRoleSchema = z.enum(MEMBER_ROLES)
export type MemberRole = z.infer<typeof memberRoleSchema>

export const LINK_ACCESS = ['none', 'view', 'edit'] as const
export const linkAccessSchema = z.enum(LINK_ACCESS)
export type LinkAccess = z.infer<typeof linkAccessSchema>

export const userSchema = z.object({
  id: z.string().min(1),
  email: z.string(),
  display_name: z.string(),
})
export type User = z.infer<typeof userSchema>

export const meSchema = z.object({ user: userSchema.nullable() })

export const documentSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  role: roleSchema,
  link_access: linkAccessSchema,
  owner_name: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
})
export type DocumentSummary = z.infer<typeof documentSchema>
export const documentListSchema = z.array(documentSchema)

export const memberSchema = z.object({
  user_id: z.string().min(1),
  email: z.string(),
  display_name: z.string(),
  role: memberRoleSchema,
})
export type Member = z.infer<typeof memberSchema>
export const memberListSchema = z.array(memberSchema)

export const ticketSchema = z.object({
  ticket: z.string().min(1),
  expires_at: z.string(),
  role: roleSchema,
})
export type Ticket = z.infer<typeof ticketSchema>

/** What every error response from the API looks like. */
export const errorBodySchema = z.object({
  code: z.string(),
  detail: z.string(),
  fields: z.record(z.string(), z.array(z.string())).optional(),
})

/** May this role change the text? (The server enforces it; this only shapes the UI.) */
export function canEditContent(role: Role): boolean {
  return role === 'editor' || role === 'owner'
}
