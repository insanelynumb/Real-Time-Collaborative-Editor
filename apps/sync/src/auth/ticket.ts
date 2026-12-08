import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from 'jose'
import { z } from 'zod'

import { isDocumentId } from '../document-id.js'

export const ROLES = ['viewer', 'commenter', 'editor', 'owner'] as const
export type Role = (typeof ROLES)[number]

/** Only editors and owners may change the text. Commenters and viewers are read-only on the body. */
export function canWriteContent(role: Role): boolean {
  return role === 'editor' || role === 'owner'
}

/**
 * Commenters, editors and owners may read and write comments. Viewers never see them: reading a
 * document's discussion is a step above reading the document (ADR 0014).
 */
export function canUseComments(role: Role): boolean {
  return role === 'commenter' || role === 'editor' || role === 'owner'
}

/** What a verified ticket tells us. Everything here was signed by Django, so it can be trusted. */
export interface Ticket {
  userId: string
  name: string
  documentId: string
  role: Role
  /** Unique per ticket; lets logs be correlated with the API request that minted it. */
  id: string
}

/**
 * Why a ticket was not accepted.
 *  - `invalid`: do not retry with this ticket (bad signature, wrong issuer/audience, wrong
 *    document, malformed, expired...). The client must obtain a new one.
 *  - `unavailable`: we could not check right now (the key server is unreachable). Nothing is
 *    wrong with the ticket; the client may try again shortly.
 */
export class TicketError extends Error {
  readonly kind: 'invalid' | 'unavailable'

  constructor(kind: 'invalid' | 'unavailable', cause?: unknown) {
    super(kind === 'invalid' ? 'ticket rejected' : 'ticket keys unavailable', { cause })
    this.name = 'TicketError'
    this.kind = kind
  }
}

const claimsSchema = z.object({
  sub: z.string().min(1).max(200),
  name: z.string().min(1).max(200),
  doc: z.string(),
  role: z.enum(ROLES),
  jti: z.string().min(1).max(200),
})

export interface VerifyOptions {
  keys: JWTVerifyGetKey
  issuer: string
  audience: string
  /** The document this connection is trying to open. A ticket for another document is useless. */
  documentId: string
}

/**
 * Check a ticket and return what it says.
 *
 * Deliberately strict:
 *  - ONE algorithm (EdDSA). Never "whatever the token says", which is how `alg: none` and
 *    HMAC-with-the-public-key forgeries work.
 *  - issuer and audience must match, so a token minted for some other service is useless here.
 *  - `exp` is required, and `iat` must be recent too, so even a token with a far-future `exp`
 *    (a bug or a leaked key) is refused.
 *  - the ticket must be for THIS document.
 */
export async function verifyTicket(token: string, options: VerifyOptions): Promise<Ticket> {
  let payload
  try {
    ;({ payload } = await jwtVerify(token, options.keys, {
      algorithms: ['EdDSA'],
      issuer: options.issuer,
      audience: options.audience,
      clockTolerance: 5, // seconds of clock drift between Django and this service
      maxTokenAge: '2m', // a ticket lives 60 s; anything older than this was not minted by us
      requiredClaims: ['exp', 'iat', 'sub', 'jti'],
    }))
  } catch (error) {
    throw classify(error)
  }

  const claims = claimsSchema.safeParse(payload)
  if (!claims.success || claims.data.doc !== options.documentId || !isDocumentId(claims.data.doc)) {
    throw new TicketError('invalid')
  }

  return {
    userId: claims.data.sub,
    name: claims.data.name,
    documentId: claims.data.doc,
    role: claims.data.role,
    id: claims.data.jti,
  }
}

function classify(error: unknown): TicketError {
  // A timeout fetching the key set, or a plain network failure (not a JOSE error at all), means we
  // could not decide: that is "unavailable", and must not be reported to the user as "forbidden".
  if (error instanceof errors.JWKSTimeout) return new TicketError('unavailable', error)
  if (!(error instanceof errors.JOSEError)) return new TicketError('unavailable', error)
  // jose wraps a failed key-set download (non-200, bad JSON) as a generic JOSEError.
  if (error.code === 'ERR_JOSE_GENERIC') return new TicketError('unavailable', error)
  return new TicketError('invalid', error)
}

/**
 * Public keys fetched from Django and cached. jose re-fetches (at most once per cooldown) when it
 * meets a key id it does not know, so a key rotation needs no restart. If Django is down while
 * keys are cached, verification keeps working.
 */
export function createRemoteKeys(jwksUrl: string): JWTVerifyGetKey {
  return createRemoteJWKSet(new URL(jwksUrl), {
    timeoutDuration: 5_000,
    cooldownDuration: 30_000,
    cacheMaxAge: 10 * 60_000,
  })
}
