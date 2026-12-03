import { randomUUID } from 'node:crypto'

import { errors, SignJWT } from 'jose'
import { describe, expect, it } from 'vitest'

import { canWriteContent, TicketError, verifyTicket, type Role } from '../src/auth/ticket.js'
import { createTicketIssuer, issuer, TEST_AUDIENCE, TEST_ISSUER, type MintOptions } from './helpers/tickets.js'

const documentId = randomUUID()

function verify(token: string, overrides: Partial<Parameters<typeof verifyTicket>[1]> = {}) {
  return verifyTicket(token, {
    keys: issuer.keys,
    issuer: TEST_ISSUER,
    audience: TEST_AUDIENCE,
    documentId,
    ...overrides,
  })
}

async function mint(options: Partial<MintOptions> = {}): Promise<string> {
  return issuer.mint({ documentId, ...options })
}

async function expectRejected(promise: Promise<unknown>, kind: 'invalid' | 'unavailable' = 'invalid') {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(TicketError)
  expect((error as TicketError).kind).toBe(kind)
}

const b64url = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')

describe('a valid ticket', () => {
  it('yields exactly what Django signed', async () => {
    const token = await mint({ userId: 'user-1', name: 'Ada', role: 'commenter' })

    const ticket = await verify(token)

    expect(ticket).toMatchObject({ userId: 'user-1', name: 'Ada', documentId, role: 'commenter' })
    expect(ticket.id).toMatch(/\S+/)
  })

  it.each<[Role, boolean]>([
    ['viewer', false],
    ['commenter', false],
    ['editor', true],
    ['owner', true],
  ])('role %s may write the content: %s', (role, canWrite) => {
    expect(canWriteContent(role)).toBe(canWrite)
  })
})

describe('forged, stale or misdirected tickets are rejected', () => {
  it('rejects an expired ticket', async () => {
    const now = Math.floor(Date.now() / 1000)
    await expectRejected(verify(await mint({ issuedAt: now - 300, expiresInSeconds: 60 })))
  })

  it('rejects a ticket whose expiry is far in the future but which was issued long ago', async () => {
    // A leaked key or a bug could mint a "valid for a year" ticket; the age limit still stops it.
    const now = Math.floor(Date.now() / 1000)
    await expectRejected(verify(await mint({ issuedAt: now - 600, expiresInSeconds: 365 * 24 * 3600 })))
  })

  it('rejects a ticket for a different document', async () => {
    await expectRejected(verify(await mint({ documentId: randomUUID() })))
  })

  it('rejects a ticket for a different audience or from a different issuer', async () => {
    await expectRejected(verify(await mint({ audience: 'some-other-service' })))
    await expectRejected(verify(await mint({ issuer: 'someone-else' })))
  })

  it('rejects a ticket signed by a different key, even one claiming our key id', async () => {
    const attacker = await createTicketIssuer(issuer.keyId)
    await expectRejected(verify(await attacker.mint({ documentId })))
  })

  it('rejects a ticket with an unknown key id', async () => {
    await expectRejected(verify(await mint({ kid: 'not-a-key-we-know' })))
  })

  it('rejects a payload that was changed after signing', async () => {
    const [header, payload, signature] = (await mint({ role: 'viewer' })).split('.')
    const claims = JSON.parse(Buffer.from(payload!, 'base64url').toString()) as Record<string, unknown>
    claims.role = 'owner'

    await expectRejected(verify(`${header}.${b64url(claims)}.${signature}`))
  })

  it('rejects "alg: none" (an unsigned token)', async () => {
    const claims = {
      sub: 'attacker',
      name: 'x',
      doc: documentId,
      role: 'owner',
      jti: 'j',
      iss: TEST_ISSUER,
      aud: TEST_AUDIENCE,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 60,
    }
    const unsigned = `${b64url({ alg: 'none', typ: 'JWT', kid: issuer.keyId })}.${b64url(claims)}.`

    await expectRejected(verify(unsigned))
  })

  it('rejects a token signed with HMAC (the "use the public key as the secret" confusion attack)', async () => {
    const forged = await new SignJWT({ sub: 'attacker', name: 'x', doc: documentId, role: 'owner', jti: 'j' })
      .setProtectedHeader({ alg: 'HS256', kid: issuer.keyId })
      .setIssuer(TEST_ISSUER)
      .setAudience(TEST_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime('1m')
      .sign(new TextEncoder().encode('any secret an attacker can derive'))

    await expectRejected(verify(forged))
  })

  it.each(['jti', 'sub', 'name', 'doc', 'role'])('rejects a ticket missing the %s claim', async (claim) => {
    await expectRejected(verify(await mint({ claims: { [claim]: undefined } })))
  })

  it('rejects a role it does not know', async () => {
    await expectRejected(verify(await mint({ claims: { role: 'admin' } })))
  })

  it.each(['', 'garbage', 'a.b', 'a.b.c', '.', '..'])('rejects the non-token %j', async (token) => {
    await expectRejected(verify(token))
  })
})

describe('when the keys cannot be fetched', () => {
  it.each([
    ['a network failure', () => new TypeError('fetch failed')],
    ['a timeout', () => new errors.JWKSTimeout()],
    ['an unexpected response', () => new errors.JOSEError('Expected 200 OK from the JSON Web Key Set HTTP response')],
  ])('reports "unavailable" for %s, not "invalid"', async (_label, makeError) => {
    const token = await mint()
    await expectRejected(
      verify(token, {
        keys: () => {
          throw makeError()
        },
      }),
      'unavailable',
    )
  })

  it('still reports a key set that simply lacks the key as "invalid"', async () => {
    await expectRejected(verify(await mint({ kid: 'rotated-away' })), 'invalid')
  })
})
