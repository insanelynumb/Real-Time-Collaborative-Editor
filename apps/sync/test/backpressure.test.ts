import { randomUUID } from 'node:crypto'

import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket as NodeWebSocket } from 'ws'

import { startTestApp, type TestApp } from './helpers/app.js'
import { connectClient, waitFor, withTimeout, type TestClient } from './helpers/client.js'
import { TEST_ORIGIN } from './helpers/tickets.js'

/**
 * LOAD SHEDDING (ADR 0016): what one node will take on before it says "not here, try again", and the
 * limit on how many bytes one connection may send. All of it against a real server over real sockets.
 */

const apps: TestApp[] = []
const clients: TestClient[] = []
const sockets: NodeWebSocket[] = []

async function start(overrides: Record<string, string> = {}): Promise<TestApp> {
  const app = await startTestApp(overrides)
  apps.push(app)
  return app
}

async function join(app: TestApp, documentId: string): Promise<TestClient> {
  const c = connectClient(app.port, documentId)
  clients.push(c)
  await withTimeout(c.synced, 8000, 'client sync')
  return c
}

afterEach(async () => {
  clients.splice(0).forEach((c) => c.destroy())
  sockets.splice(0).forEach((s) => s.terminate())
  await Promise.all(apps.splice(0).map((a) => a.stop()))
})

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const statusOf = async (app: TestApp): Promise<{ documents: number; connections: number; openSockets: number }> =>
  (await (await fetch(`http://127.0.0.1:${app.port}/statusz`)).json()) as never

/** A bare WebSocket handshake. Resolves with the HTTP status the server answered, and its Retry-After if any. */
function handshake(app: TestApp, { keepOpen = false }: { keepOpen?: boolean } = {}): Promise<{ status: number; retryAfter: string | undefined }> {
  return new Promise((resolve) => {
    const socket = new NodeWebSocket(`ws://127.0.0.1:${app.port}/`, { headers: { Origin: TEST_ORIGIN } })
    sockets.push(socket)
    socket.on('open', () => {
      if (!keepOpen) socket.close()
      resolve({ status: 101, retryAfter: undefined })
    })
    socket.on('unexpected-response', (_request, response) => {
      resolve({ status: response.statusCode ?? 0, retryAfter: response.headers['retry-after'] })
      response.destroy()
    })
    socket.on('error', () => undefined)
  })
}

describe('draining', () => {
  it('refuses new connections with 503, so a router can send them to another node, and does not drop people already connected', async () => {
    const app = await start()
    const inside = await join(app, randomUUID())

    app.app.drain()
    const refused = await handshake(app)

    expect(refused).toEqual({ status: 503, retryAfter: '1' })
    expect(inside.disconnects()).toBe(0) // draining is not shutting down: the people inside are moved later, after their edits are saved
  })
})

describe('the connection limit', () => {
  it('refuses a new connection with 503 and a Retry-After once the node is full, and takes it again when room is made', async () => {
    const app = await start({ SYNC_MAX_CONNECTIONS: '2' })
    const first = await join(app, randomUUID())
    await join(app, randomUUID())

    const refused = await handshake(app)

    expect(refused).toEqual({ status: 503, retryAfter: '5' })
    expect(await statusOf(app)).toMatchObject({ openSockets: 2 })

    first.destroy()
    await waitFor(async () => (await statusOf(app)).openSockets === 1, { message: 'the socket count to drop' })
    expect((await handshake(app)).status).toBe(101)
  })

  it('counts connections that never finish authenticating, so they cannot be used to fill a node for free', async () => {
    const app = await start({ SYNC_MAX_CONNECTIONS: '2' })
    expect((await handshake(app, { keepOpen: true })).status).toBe(101)
    expect((await handshake(app, { keepOpen: true })).status).toBe(101)

    expect((await handshake(app)).status).toBe(503)
  })

  it('does not disturb the people already connected when it refuses someone', async () => {
    const app = await start({ SYNC_MAX_CONNECTIONS: '1' })
    const id = randomUUID()
    const one = await join(app, id)

    expect((await handshake(app)).status).toBe(503)

    one.ydoc.getText('t').insert(0, 'still working')
    await waitFor(async () => (await app.store.load(id)) !== null, { message: 'the save' })
    expect(one.disconnects()).toBe(0)
  })
})

describe('the document limit', () => {
  it('refuses to open one more document, but never refuses people joining one that is already open', async () => {
    const app = await start({ SYNC_MAX_DOCUMENTS: '1' })
    const open = randomUUID()
    await join(app, open)

    const another = connectClient(app.port, randomUUID())
    clients.push(another)
    expect(await withTimeout(another.rejected, 5000, 'a refusal')).toBe('Unavailable')

    const joiner = await join(app, open) // the document that IS open: welcome
    expect(joiner).toBeDefined()
    expect((await statusOf(app)).documents).toBe(1)
  })

  it('opens documents again once the node has let one go', async () => {
    const app = await start({ SYNC_MAX_DOCUMENTS: '1' })
    const first = await join(app, randomUUID())
    first.destroy()
    await waitFor(async () => (await statusOf(app)).documents === 0, { timeoutMs: 15_000, message: 'the node to unload the document' })

    expect(await join(app, randomUUID())).toBeDefined()
  })
})

describe('the byte limit', () => {
  // A tiny payload cap makes the bucket's burst 2 KB; 20 KB/s sustained is far above typing and far below a flood.
  const limits = { SYNC_MAX_PAYLOAD_BYTES: '2048', SYNC_MESSAGE_BYTES_PER_SECOND: '20000' }

  it('hangs up on a connection that sends more data than it may, even though it sends few messages', async () => {
    const app = await start(limits)
    const c = await join(app, randomUUID())
    const text = c.ydoc.getText('t')

    for (let i = 0; i < 4; i += 1) text.insert(0, 'x'.repeat(1500)) // four messages, ~6 KB at once

    await waitFor(() => c.disconnects() >= 1, { message: 'the server to hang up' })
  })

  it('leaves an ordinary typist alone', async () => {
    const app = await start(limits)
    const c = await join(app, randomUUID())
    const text = c.ydoc.getText('t')

    for (let i = 0; i < 100; i += 1) {
      text.insert(text.length, 'a')
      await sleep(15)
    }

    expect(c.disconnects()).toBe(0)
    await waitFor(async () => (await app.store.load(c.provider.configuration.name)) !== null, { message: 'the text to be saved' })
  })

  it('still lets a first sync as large as the largest message through', async () => {
    const app = await start(limits)
    const id = randomUUID()
    const author = await join(app, id)
    author.ydoc.getText('t').insert(0, 'y'.repeat(1200)) // one message, well under the 2 KB burst
    await waitFor(async () => (await app.store.load(id)) !== null, { message: 'the save' })

    const late = await join(app, id) // receives it, and the server is never asked to take more than one message from it

    expect(late.ydoc.getText('t').length).toBe(1200)
    expect(late.disconnects()).toBe(0)
  })
})
