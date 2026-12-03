import { randomUUID } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket as NodeWebSocket } from 'ws'
import * as Y from 'yjs'

import type { Role } from '../src/auth/ticket.js'
import { startTestApp, type TestApp } from './helpers/app.js'
import { connectClient, waitFor, withTimeout, type TestClient } from './helpers/client.js'
import { createTicketIssuer, issuer, TEST_ORIGIN } from './helpers/tickets.js'

let running: TestApp | undefined
const clients: TestClient[] = []

function connect(documentName: string, options: Parameters<typeof connectClient>[2] = {}): TestClient {
  const client = connectClient(running!.port, documentName, options)
  clients.push(client)
  return client
}

afterEach(async () => {
  for (const client of clients.splice(0)) client.destroy()
  await running?.stop()
  running = undefined
})

/** Try a raw WebSocket handshake and report how the server answered it. */
function handshake(port: number, headers: Record<string, string>): Promise<{ status: number; headers: IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const socket = new NodeWebSocket(`ws://127.0.0.1:${port}`, { headers })
    socket.on('open', () => {
      socket.close()
      resolve({ status: 101, headers: {} })
    })
    socket.on('unexpected-response', (_request, response) => {
      resolve({ status: response.statusCode ?? 0, headers: response.headers })
      response.destroy()
    })
    socket.on('error', reject)
  })
}

function documentsLoaded(): number {
  return running!.app.server.hocuspocus.getDocumentsCount()
}

/** Decode what is stored for a document into a fresh Y.Doc so its contents can be inspected. */
async function stored(documentId: string): Promise<Y.Doc | null> {
  const state = await running!.store.load(documentId)
  if (!state) return null
  const doc = new Y.Doc()
  Y.applyUpdate(doc, state)
  return doc
}

describe('a connection needs a valid ticket', () => {
  const cases: Array<[string, (documentId: string) => () => Promise<string>]> = [
    ['no ticket at all', () => () => Promise.resolve('')],
    ['a garbage ticket', () => () => Promise.resolve('not.a.jwt')],
    ['a ticket for a different document', () => () => issuer.mint({ documentId: randomUUID() })],
    [
      'an expired ticket',
      (documentId) => () =>
        issuer.mint({ documentId, issuedAt: Math.floor(Date.now() / 1000) - 600, expiresInSeconds: 60 }),
    ],
    [
      'a ticket signed with someone else’s key',
      (documentId) => async () => (await createTicketIssuer(issuer.keyId)).mint({ documentId }),
    ],
    ['a ticket for another audience', (documentId) => () => issuer.mint({ documentId, audience: 'other' })],
  ]

  it.each(cases)('refuses %s, and loads nothing', async (_label, makeToken) => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    running = await startTestApp()
    const documentId = randomUUID()
    const client = connect(documentId, { token: makeToken(documentId) })

    expect(await withTimeout(client.rejected, 5000, 'rejection')).toBe('Forbidden')

    expect(documentsLoaded()).toBe(0)
    expect(consoleError).not.toHaveBeenCalled() // a rejection must not print a stack trace
    consoleError.mockRestore()
  })

  it('tells the client to retry (not "forbidden") when the ticket keys cannot be fetched', async () => {
    running = await startTestApp(
      {},
      {
        ticketKeys: () => {
          throw new TypeError('fetch failed')
        },
      },
    )
    const client = connect(randomUUID())

    expect(await withTimeout(client.rejected, 5000, 'rejection')).toBe('Unavailable')
    expect(documentsLoaded()).toBe(0)
  })

  it('does not trust a document name the ticket was not issued for, even when it is valid', async () => {
    running = await startTestApp()
    const allowed = randomUUID()
    const other = randomUUID()
    const client = connect(other, { token: () => issuer.mint({ documentId: allowed, role: 'owner' }) })

    expect(await withTimeout(client.rejected, 5000, 'rejection')).toBe('Forbidden')
  })
})

describe('roles are enforced by the server', () => {
  it.each<[Role, string]>([
    ['viewer', 'readonly'],
    ['commenter', 'readonly'],
    ['editor', 'read-write'],
    ['owner', 'read-write'],
  ])('a %s is granted the %s scope', async (role, scope) => {
    running = await startTestApp()
    const client = connect(randomUUID(), { role })

    expect(await withTimeout(client.authenticated, 5000, 'authentication')).toBe(scope)
  })

  it('a viewer reads what editors write, but cannot change the document', async () => {
    running = await startTestApp()
    const documentId = randomUUID()
    const editor = connect(documentId, { role: 'editor' })
    const viewer = connect(documentId, { role: 'viewer' })
    await Promise.all([editor.synced, viewer.synced])

    editor.ydoc.getMap('probe').set('legit', 1)
    await waitFor(() => viewer.ydoc.getMap('probe').get('legit') === 1, { message: 'the viewer to receive the edit' })

    // A tampered client: the toolbar is hidden, but nothing stops this script from writing.
    viewer.ydoc.getMap('probe').set('hacked', true)
    await new Promise((resolve) => setTimeout(resolve, 400))

    const live = running.app.server.hocuspocus.documents.get(documentId)!
    expect(live.getMap('probe').get('hacked')).toBeUndefined()
    expect(editor.ydoc.getMap('probe').get('hacked')).toBeUndefined()

    await waitFor(async () => (await stored(documentId))?.getMap('probe').get('legit') === 1, {
      message: 'the legitimate edit to be saved',
    })
    expect((await stored(documentId))!.getMap('probe').has('hacked')).toBe(false)
  })

  it('a client demoted to viewer cannot push the edits it made while it was offline', async () => {
    running = await startTestApp()
    const documentId = randomUUID()
    const editor = connect(documentId, { role: 'editor' })
    await editor.synced

    // Edits made BEFORE connecting, then presented in the very first sync (a different message
    // path from live updates, and the one an offline-then-demoted user would hit).
    const offline = new Y.Doc()
    offline.getMap('probe').set('smuggled', true)
    const viewer = connect(documentId, { role: 'viewer', ydoc: offline })
    await viewer.synced
    await new Promise((resolve) => setTimeout(resolve, 400))

    expect(running.app.server.hocuspocus.documents.get(documentId)!.getMap('probe').has('smuggled')).toBe(false)
    expect(editor.ydoc.getMap('probe').has('smuggled')).toBe(false)
  })

  it('an editor’s changes are applied and saved (the control for the tests above)', async () => {
    running = await startTestApp()
    const documentId = randomUUID()
    const editor = connect(documentId, { role: 'editor' })
    await editor.synced

    editor.ydoc.getMap('probe').set('k', 'v')

    await waitFor(async () => (await stored(documentId))?.getMap('probe').get('k') === 'v', {
      message: 'the edit to be saved',
    })
  })
})

describe('the Origin of a WebSocket handshake is checked', () => {
  it('accepts the configured origin', async () => {
    running = await startTestApp()

    expect((await handshake(running.port, { Origin: TEST_ORIGIN })).status).toBe(101)
  })

  it.each([
    ['a different site', 'https://evil.example'],
    ['no Origin header (not a browser)', ''],
    ['the opaque "null" origin (sandboxed pages)', 'null'],
    ['a different port on the same host', 'http://localhost:5174'],
    ['a different scheme', 'https://localhost:5173'],
    ['a look-alike that merely starts with the right text', `${TEST_ORIGIN}.evil.example`],
    ['a look-alike that merely ends with the right text', 'https://evil.example/http://localhost:5173'],
  ])('refuses %s with 403 before anything is upgraded', async (_label, origin) => {
    running = await startTestApp()
    const headers: Record<string, string> = origin === '' ? {} : { Origin: origin }

    const result = await handshake(running.port, headers)

    expect(result.status, `unexpected response headers: ${JSON.stringify(result.headers)}`).toBe(403)
    expect(running.app.server.hocuspocus.getConnectionsCount()).toBe(0)
  })

  it('stops a page on another site from syncing a document even with a perfectly valid ticket', async () => {
    running = await startTestApp()
    const documentId = randomUUID()
    const client = connect(documentId, { origin: 'https://evil.example', fastReconnect: false })

    const outcome = await Promise.race([
      client.synced.then(() => 'synced'),
      new Promise((resolve) => setTimeout(() => resolve('never synced'), 600)),
    ])

    expect(outcome).toBe('never synced')
    expect(documentsLoaded()).toBe(0)
  })
})

describe('connection attempts are rate limited per address', () => {
  it('refuses attempts beyond the limit with 429 and a Retry-After', async () => {
    running = await startTestApp({ SYNC_UPGRADE_RATE_LIMIT_PER_MINUTE: '3' })

    const statuses: number[] = []
    let retryAfter: string | string[] | undefined
    for (let i = 0; i < 5; i++) {
      const result = await handshake(running.port, { Origin: TEST_ORIGIN })
      statuses.push(result.status)
      if (result.status === 429) retryAfter = result.headers['retry-after']
    }

    expect(statuses).toEqual([101, 101, 101, 429, 429])
    expect(Number(retryAfter)).toBeGreaterThanOrEqual(1)
  })

  it('counts refused attempts too, so a flood from a bad origin is also cut off', async () => {
    running = await startTestApp({ SYNC_UPGRADE_RATE_LIMIT_PER_MINUTE: '2' })

    const statuses = []
    for (let i = 0; i < 4; i++) statuses.push((await handshake(running.port, { Origin: 'https://evil.example' })).status)

    expect(statuses).toEqual([403, 403, 429, 429])
  })

  it('ignores X-Forwarded-For when no proxy is trusted: a client cannot dodge the limit by lying', async () => {
    running = await startTestApp({ SYNC_UPGRADE_RATE_LIMIT_PER_MINUTE: '2' })

    const statuses = []
    for (let i = 0; i < 4; i++) {
      statuses.push((await handshake(running.port, { Origin: TEST_ORIGIN, 'X-Forwarded-For': `203.0.113.${i}` })).status)
    }

    expect(statuses).toEqual([101, 101, 429, 429])
  })

  it('with one trusted proxy, limits each real client separately and cannot be fooled by a forged entry', async () => {
    running = await startTestApp({ SYNC_UPGRADE_RATE_LIMIT_PER_MINUTE: '2', SYNC_TRUSTED_PROXY_COUNT: '1' })
    const as = (address: string) => handshake(running!.port, { Origin: TEST_ORIGIN, 'X-Forwarded-For': address })

    expect([(await as('198.51.100.1')).status, (await as('198.51.100.1')).status]).toEqual([101, 101])
    expect((await as('198.51.100.1')).status).toBe(429) // client 1 is out of attempts
    expect((await as('198.51.100.2')).status).toBe(101) // client 2 has its own allowance
    // The client lies about being someone else; our proxy appended the true address on the right.
    expect((await as('6.6.6.6, 198.51.100.1')).status).toBe(429)
  })
})

describe('when someone’s access changes', () => {
  async function twoPeople(role: () => Role) {
    running = await startTestApp()
    const documentId = randomUUID()
    const alice = connect(documentId, {
      userId: 'alice',
      token: () => issuer.mint({ documentId, userId: 'alice', role: role() }),
    })
    const bob = connect(documentId, { userId: 'bob', role: 'editor' })
    await Promise.all([alice.synced, bob.synced])
    return { documentId, alice, bob }
  }

  it('closes only that person’s connection, and they come back with their new role', async () => {
    let aliceRole: Role = 'editor'
    const { documentId, alice, bob } = await twoPeople(() => aliceRole)
    expect(await alice.authenticated).toBe('read-write')

    aliceRole = 'viewer' // the owner demoted her
    running!.announce({ documentId, userId: 'alice' })

    await waitFor(() => alice.disconnects() >= 1, { message: 'alice to be disconnected' })
    await waitFor(() => alice.provider.authorizedScope === 'readonly', { message: 'alice to return read-only' })
    expect(bob.disconnects()).toBe(0) // bob never noticed
  })

  it('refuses a person who lost access when they try to come back', async () => {
    let hasAccess = true
    const { documentId, alice, bob } = await twoPeople(() => 'editor')
    // Replace alice with a client whose ticket request starts failing, like Django answering 403.
    alice.destroy()
    const removed = connect(documentId, {
      userId: 'carol',
      token: () => (hasAccess ? issuer.mint({ documentId, userId: 'carol' }) : Promise.reject(new Error('403'))),
    })
    await removed.synced
    const document = running!.app.server.hocuspocus.documents.get(documentId)!
    expect(document.getConnectionsCount()).toBe(2) // bob and carol

    hasAccess = false
    running!.announce({ documentId, userId: 'carol' })

    expect(await withTimeout(removed.rejected, 5000, 'carol to be refused')).toContain('403')
    await waitFor(() => document.getConnectionsCount() === 1, { message: 'only bob to remain' })
    expect(bob.disconnects()).toBe(0)
  })

  it('with no person named (link access changed, document deleted), everyone on that document reconnects', async () => {
    const { documentId, alice, bob } = await twoPeople(() => 'editor')
    const elsewhere = randomUUID()
    const bystander = connect(elsewhere)
    await bystander.synced

    running!.announce({ documentId, userId: null })

    await waitFor(() => alice.disconnects() >= 1 && bob.disconnects() >= 1, { message: 'both to be disconnected' })
    expect(bystander.disconnects()).toBe(0) // a different document is unaffected
  })

  it('"all" (we may have missed events) closes every connection on every document', async () => {
    const { alice, bob } = await twoPeople(() => 'editor')
    const other = connect(randomUUID())
    await other.synced

    running!.announce('all')

    await waitFor(() => [alice, bob, other].every((client) => client.disconnects() >= 1), {
      message: 'everyone to be disconnected',
    })
  })

  it('announcements about documents or people we do not have are harmless', async () => {
    const { alice } = await twoPeople(() => 'editor')

    running!.announce({ documentId: randomUUID(), userId: null })
    running!.announce({ documentId: alice.provider.configuration.name, userId: 'nobody-here' })
    await new Promise((resolve) => setTimeout(resolve, 200))

    expect(alice.disconnects()).toBe(0)
  })

  it('every reconnect re-syncs, so nobody loses an edit made around the disconnect', async () => {
    const { documentId, alice, bob } = await twoPeople(() => 'editor')
    running!.announce({ documentId, userId: null })
    await waitFor(() => alice.disconnects() >= 1, { message: 'a disconnect' })

    alice.ydoc.getMap('probe').set('from-alice', 1) // typed during the gap
    bob.ydoc.getMap('probe').set('from-bob', 2)

    await waitFor(
      () => alice.ydoc.getMap('probe').get('from-bob') === 2 && bob.ydoc.getMap('probe').get('from-alice') === 1,
      { message: 'both edits to converge' },
    )
  })
})

describe('connections do not live forever', () => {
  it('closes a connection after the maximum age, forcing a fresh ticket', async () => {
    let now = Date.now()
    running = await startTestApp(
      { SYNC_MAX_CONNECTION_AGE_SECONDS: '10' },
      { clock: () => now, sweepIntervalMs: 20 },
    )
    const documentId = randomUUID()
    let ticketsRequested = 0
    const client = connect(documentId, {
      token: () => {
        ticketsRequested += 1
        return issuer.mint({ documentId })
      },
    })
    await client.synced
    expect(ticketsRequested).toBe(1)

    now += 12_000 // past 10 s even with the +10% jitter

    await waitFor(() => client.disconnects() >= 1, { message: 'the connection to be closed' })
    await waitFor(() => ticketsRequested >= 2 && client.provider.isAuthenticated, { message: 'a fresh ticket and reconnect' })
  })

  it('leaves young connections alone', async () => {
    const now = Date.now()
    running = await startTestApp({ SYNC_MAX_CONNECTION_AGE_SECONDS: '600' }, { clock: () => now, sweepIntervalMs: 20 })
    const client = connect(randomUUID())
    await client.synced

    await new Promise((resolve) => setTimeout(resolve, 300))

    expect(client.disconnects()).toBe(0)
  })
})

describe('a connection cannot flood the server', () => {
  it('is closed when it sends far faster than any real client, without a stack trace in the logs', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    running = await startTestApp({ SYNC_MESSAGE_BURST: '12', SYNC_MESSAGE_RATE_PER_SECOND: '1' })
    const documentId = randomUUID()
    const client = connect(documentId)
    await client.synced

    const map = client.ydoc.getMap('flood')
    for (let i = 0; i < 80; i++) map.set(`k${i}`, i) // 80 separate updates, as fast as possible

    await waitFor(() => client.disconnects() >= 1, { message: 'the flooding connection to be closed' })
    expect(consoleError).not.toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it('lets an honest client reconnect and carry on (its state is re-synced in one message)', async () => {
    running = await startTestApp({ SYNC_MESSAGE_BURST: '12', SYNC_MESSAGE_RATE_PER_SECOND: '1' })
    const documentId = randomUUID()
    const client = connect(documentId)
    await client.synced
    for (let i = 0; i < 80; i++) client.ydoc.getMap('flood').set(`k${i}`, i)
    await waitFor(() => client.disconnects() >= 1, { message: 'the connection to be closed' })

    await waitFor(() => client.provider.isAuthenticated && client.provider.synced, { message: 'to be back' })

    await waitFor(
      () => running!.app.server.hocuspocus.documents.get(documentId)?.getMap('flood').get('k79') === 79,
      { message: 'the full state to arrive after reconnecting' },
    )
  })
})
