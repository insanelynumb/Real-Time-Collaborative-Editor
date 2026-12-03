import { randomUUID } from 'node:crypto'

import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  SignJWT,
  type CryptoKey,
  type JWK,
  type JWTVerifyGetKey,
} from 'jose'

import type { Role } from '../../src/auth/ticket.js'

export const TEST_ISSUER = 'collab-api'
export const TEST_AUDIENCE = 'collab-sync'
export const TEST_ORIGIN = 'http://localhost:5173'

export interface MintOptions {
  documentId: string
  role?: Role
  userId?: string
  name?: string
  issuer?: string
  audience?: string
  /** Seconds since the epoch. Defaults to now. */
  issuedAt?: number
  /** Defaults to 60, like the real API. */
  expiresInSeconds?: number
  /** Claims to add or overwrite (use `undefined` to remove one). */
  claims?: Record<string, unknown>
  /** Defaults to this issuer's own key id. */
  kid?: string
}

export interface TicketIssuer {
  /** What the sync service is given to verify tickets (the real one fetches this from Django). */
  keys: JWTVerifyGetKey
  keyId: string
  mint(options: MintOptions): Promise<string>
}

/** A throwaway Ed25519 key pair standing in for Django's ticket-signing key. */
export async function createTicketIssuer(keyId = 'test-key'): Promise<TicketIssuer> {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA', { extractable: true })
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid: keyId, alg: 'EdDSA', use: 'sig' }
  return {
    keys: createLocalJWKSet({ keys: [jwk] }),
    keyId,
    mint: (options) => sign(privateKey, options, keyId),
  }
}

export async function sign(privateKey: CryptoKey, options: MintOptions, defaultKeyId: string): Promise<string> {
  const issuedAt = options.issuedAt ?? Math.floor(Date.now() / 1000)
  const claims: Record<string, unknown> = {
    sub: options.userId ?? `user-${randomUUID()}`,
    name: options.name ?? 'Test User',
    doc: options.documentId,
    role: options.role ?? 'editor',
    jti: randomUUID(),
    ...options.claims,
  }
  for (const [key, value] of Object.entries(claims)) if (value === undefined) delete claims[key]

  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'EdDSA', kid: options.kid ?? defaultKeyId })
    .setIssuer(options.issuer ?? TEST_ISSUER)
    .setAudience(options.audience ?? TEST_AUDIENCE)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + (options.expiresInSeconds ?? 60))
    .sign(privateKey)
}

/** The issuer every test shares: the app under test trusts it. */
export const issuer = await createTicketIssuer()
