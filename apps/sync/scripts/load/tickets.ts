import { createPrivateKey, createPublicKey, randomUUID } from 'node:crypto'

import { calculateJwkThumbprint, SignJWT, type JWK } from 'jose'

/**
 * Signs WebSocket tickets the way Django does, from the same seed (apps/api/documents/tickets.py): an
 * Ed25519 key made from 32 raw bytes, and a `kid` that is the RFC 7638 thumbprint of the public key.
 *
 * This lets a load run skip Django's rate limits (which exist to stop abuse, and would otherwise be
 * the thing being measured). It is only acceptable against a THROWAWAY stack, because anyone holding
 * the seed can open any document as anyone. The load runner refuses to start without
 * `--confirm-disposable` for that reason.
 */

// The fixed bytes that turn 32 raw key bytes into a PKCS#8 "Ed25519 private key" structure.
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')

export type LoadRole = 'viewer' | 'commenter' | 'editor' | 'owner'

export interface TicketRequest {
  documentId: string
  role: LoadRole
  userId: string
  name: string
}

export interface TicketMinter {
  keyId: string
  /** The public half, in the form the sync service's key set uses. */
  publicJwk: JWK
  mint(request: TicketRequest): Promise<string>
}

export async function createTicketMinter(seed: string, issuer = 'collab-api', audience = 'collab-sync'): Promise<TicketMinter> {
  const raw = Buffer.from(seed, 'base64url')
  if (raw.length !== 32 || raw.toString('base64url') !== seed.replace(/=+$/, '')) {
    throw new Error('TICKET_SIGNING_SEED must be exactly 32 bytes, written as base64url')
  }
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, raw]), format: 'der', type: 'pkcs8' })
  const x = createPublicKey(privateKey).export({ format: 'jwk' }).x
  if (x === undefined) throw new Error('could not derive the public key')
  const keyId = await calculateJwkThumbprint({ kty: 'OKP', crv: 'Ed25519', x }, 'sha256')

  return {
    keyId,
    publicJwk: { kty: 'OKP', crv: 'Ed25519', x, kid: keyId, use: 'sig', alg: 'EdDSA' },
    mint: ({ documentId, role, userId, name }) => {
      const issuedAt = Math.floor(Date.now() / 1000)
      return new SignJWT({ sub: userId, name, doc: documentId, role, jti: randomUUID() })
        .setProtectedHeader({ alg: 'EdDSA', kid: keyId })
        .setIssuer(issuer)
        .setAudience(audience)
        .setIssuedAt(issuedAt)
        .setExpirationTime(issuedAt + 60)
        .sign(privateKey)
    },
  }
}
