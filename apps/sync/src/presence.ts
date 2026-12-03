import { createHash } from 'node:crypto'

import { z } from 'zod'

/**
 * PRESENCE: who is in a document and where their cursor is.
 *
 * Presence rides on Yjs "awareness": every client publishes a small JSON state and the server relays
 * it to everyone else. The protocol has NO notion of ownership: any client may publish a state for
 * ANY client id, remove anyone's state, and put any JSON in it (a 5 MB blob, a forged name). A
 * browser's "name" and "colour" are therefore just claims, and in a security review "the server
 * never trusts the client for identity or cursor labels" (architecture invariant 4) has to be
 * ENFORCED here, not hoped for.
 *
 * The policy, applied to every inbound awareness update before it reaches anyone else:
 *   1. WHO: `user` is built by the server from the signed ticket. Whatever the client sent is ignored.
 *   2. WHAT: only a strictly validated cursor survives; every other key is dropped.
 *   3. OWNERSHIP: a connection may only publish or remove the client ids it owns, and only a few.
 */

/**
 * Twelve colours, each with at least 4.5:1 contrast against the white label text drawn on them
 * (WCAG AA; checked by a test), and visibly different from one another.
 */
export const PRESENCE_COLORS = [
  '#b91c1c',
  '#c2410c',
  '#a16207',
  '#4d7c0f',
  '#15803d',
  '#0f766e',
  '#0369a1',
  '#1d4ed8',
  '#4338ca',
  '#7e22ce',
  '#a21caf',
  '#be185d',
] as const

/** A person's colour is the same every time (derived from their id) unless a collaborator already has it. */
export function pickColor(userId: string, taken: ReadonlySet<string>): string {
  const start = createHash('sha256').update(userId).digest().readUInt32BE(0) % PRESENCE_COLORS.length
  for (let step = 0; step < PRESENCE_COLORS.length; step += 1) {
    const color = PRESENCE_COLORS[(start + step) % PRESENCE_COLORS.length] as string
    if (!taken.has(color)) return color
  }
  return PRESENCE_COLORS[start] as string // more people than colours: sharing is unavoidable
}

/**
 * An id other collaborators can use to recognise "the same person in two tabs", without being
 * handed the person's account id. It is pseudonymous, not secret.
 */
export function presenceId(userId: string, documentId: string): string {
  return createHash('sha256').update(`${documentId}:${userId}`).digest('hex').slice(0, 12)
}

const MAX_NAME_LENGTH = 80

/** What others see. Link visitors have no name, so they get a short distinguishing suffix. */
export function presenceName(userId: string, signedName: string, pid: string): string {
  if (userId.startsWith('anon:')) return `Anonymous ${pid.slice(0, 4)}`
  const name = signedName.replace(/\s+/g, ' ').trim()
  return name === '' ? 'Someone' : name.slice(0, MAX_NAME_LENGTH)
}

/** A browser tab publishes presence for exactly one client; a few more leaves room for an id collision being resolved. */
export const MAX_PRESENCE_CLIENTS_PER_CONNECTION = 4

export interface PresenceIdentity {
  id: string
  name: string
  color: string
}

/**
 * The one stateless message the server sends on its own initiative: "this is how you appear to
 * others". The client uses it to draw its own chip in the colour everyone else sees.
 */
export function selfMessage(identity: PresenceIdentity): string {
  return JSON.stringify({ type: 'presence.self', ...identity })
}

// A Yjs relative position: it points at a character by id (not by offset), which is why a cursor stays
// on its character while others type around it. The editor publishes RelativePosition OBJECTS, and
// JSON.stringify writes their unset fields as `null` (Y.relativePositionToJSON omits them instead), so
// every reference field accepts both. Rejecting the null form drops every real cursor (found in a real browser).
const itemId = z.object({ client: z.number().int().nonnegative(), clock: z.number().int().nonnegative() }).strict()
const relativePosition = z
  .object({
    type: itemId.nullish(),
    tname: z.string().max(100).nullish(),
    item: itemId.nullish(),
    assoc: z.number().int().min(-1).max(1).optional(),
  })
  .strict()
const cursorSchema = z.object({ anchor: relativePosition, head: relativePosition }).strict()

export type Cursor = z.infer<typeof cursorSchema>

export interface PresenceState {
  user: PresenceIdentity
  cursor?: Cursor
}

/** The only state the server will relay: the server's own idea of who this is, plus a valid cursor if there is one. */
export function sanitizeState(raw: unknown, identity: PresenceIdentity): PresenceState {
  const cursor = cursorSchema.safeParse(isRecord(raw) ? raw.cursor : undefined)
  return cursor.success ? { user: identity, cursor: cursor.data } : { user: identity }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export interface PresenceUpdate {
  /** Decoded states in the inbound update. Rewritten IN PLACE. */
  states: Map<number, Record<string, unknown>>
  /** Clients the update removes. Edited IN PLACE. */
  removedClients: Set<number>
  identity: PresenceIdentity
  /** Client ids this connection already owns. */
  owned: ReadonlySet<number>
  /** Is this client id owned by some OTHER connection? Only asked about ids this connection does not own yet. */
  ownedByOther: (clientId: number) => boolean
  /** How many client ids one connection may own. A normal browser tab owns exactly one. */
  maxClients: number
}

/**
 * Apply the policy to one update. Returns how many entries were refused, so the caller can log abuse
 * (once per connection, not once per message).
 */
export function applyPresencePolicy(update: PresenceUpdate): number {
  const { states, removedClients, identity, owned, ownedByOther, maxClients } = update
  let refused = 0

  // A connection can only remove presence it owns. Without this, anyone could blank everyone else out.
  for (const clientId of [...removedClients]) {
    if (!owned.has(clientId)) {
      removedClients.delete(clientId)
      refused += 1
    }
  }

  let claimed = owned.size
  for (const [clientId, state] of [...states]) {
    if (!owned.has(clientId)) {
      // A new client id for this connection: it must be unclaimed, and within the allowance.
      if (claimed >= maxClients || ownedByOther(clientId)) {
        states.delete(clientId)
        refused += 1
        continue
      }
      claimed += 1
    }
    states.set(clientId, { ...sanitizeState(state, identity) })
  }
  return refused
}
