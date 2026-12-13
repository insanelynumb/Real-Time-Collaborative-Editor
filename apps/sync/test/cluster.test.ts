import { randomUUID } from 'node:crypto'

import * as Y from 'yjs'
import { afterEach, describe, expect, it, inject } from 'vitest'

import { documentIdInPath } from '../src/auth/request.js'
import { parseRedisUrl } from '../src/fanout.js'
import { startTestApp, type TestApp } from './helpers/app.js'
import { presenceOf } from './helpers/awareness.js'
import { connectClient, waitFor, withTimeout, type TestClient } from './helpers/client.js'
import { canonical, contentOf, docOf, ok, openHistory, paragraph, setContent, waitForServerContent } from './helpers/history.js'
import { FlakyProxy } from './helpers/proxy.js'

/**
 * RUNNING MORE THAN ONE NODE (ADR 0015).
 *
 * Every test here starts REAL servers on real ports, sharing the real Postgres and the real Redis the
 * rest of the suite uses, and connects REAL providers over real WebSockets. The router (nginx) is not
 * here: it is tested by the end-to-end script against the real stack. What is tested here is what each
 * node must do for the router's promise to be safe: keep one document in step across two nodes when
 * it is open on both, and refuse a connection whose path would send it to the wrong place.
 */

const apps: TestApp[] = []
const clients: TestClient[] = []
const proxies: FlakyProxy[] = []

/** Each test gets its own channel prefix, so tests running in parallel never overhear one another in the shared Redis. */
const newPrefix = () => `cluster-test-${randomUUID()}`

async function node(
  name: string,
  prefix: string,
  overrides: Record<string, string> = {},
  redisUrl?: string,
): Promise<TestApp> {
  const app = await startTestApp(
    { SYNC_NAME: name, ...overrides },
    { fanout: { prefix, ...(redisUrl === undefined ? {} : { url: redisUrl }) } },
  )
  apps.push(app)
  return app
}

async function join(app: TestApp, documentId: string, options: Parameters<typeof connectClient>[2] = {}): Promise<TestClient> {
  const c = connectClient(app.port, documentId, options)
  clients.push(c)
  await withTimeout(c.synced, 8000, 'client sync')
  return c
}

afterEach(async () => {
  clients.splice(0).forEach((c) => c.destroy())
  await Promise.all(apps.splice(0).map((a) => a.stop()))
  await Promise.all(proxies.splice(0).map((p) => p.close()))
})

const text = (c: TestClient) => c.ydoc.getText('scratch')
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const statusOf = async (app: TestApp, documentId?: string): Promise<{ node: string; documents: number; connections: number; fanout: string; loaded?: boolean }> => {
  const query = documentId === undefined ? '' : `?doc=${documentId}`
  return (await (await fetch(`http://127.0.0.1:${app.port}/statusz${query}`)).json()) as never
}
const storedText = async (app: TestApp, id: string): Promise<string> => {
  const state = await app.store.load(id)
  const doc = new Y.Doc()
  if (state) Y.applyUpdate(doc, state)
  return doc.getText('scratch').toJSON()
}

describe('one document open on two nodes', () => {
  it('passes edits between a client on each node, in both directions', async () => {
    const prefix = newPrefix()
    const a = await node('node-a', prefix)
    const b = await node('node-b', prefix)
    const id = randomUUID()
    const onA = await join(a, id)
    const onB = await join(b, id)

    text(onA).insert(0, 'hello from A')
    await waitFor(() => text(onB).toJSON() === 'hello from A', { message: 'A to reach B' })
    text(onB).insert(text(onB).length, ' and from B')
    await waitFor(() => text(onA).toJSON() === 'hello from A and from B', { message: 'B to reach A' })
  })

  it('merges edits made at the same moment on different nodes', async () => {
    const prefix = newPrefix()
    const a = await node('node-a', prefix)
    const b = await node('node-b', prefix)
    const id = randomUUID()
    const onA = await join(a, id)
    const onB = await join(b, id)

    // Concurrent, at the same position: the CRDT must keep both and put them in the same order everywhere.
    text(onA).insert(0, 'AAAA')
    text(onB).insert(0, 'BBBB')

    await waitFor(() => text(onA).length === 8 && text(onB).length === 8, { message: 'both edits to arrive' })
    expect(text(onA).toJSON()).toBe(text(onB).toJSON())
    expect(text(onA).toJSON()).toMatch(/^(AAAABBBB|BBBBAAAA)$/)
  })

  it('gives a node that opens the document later everything the first node holds, even edits not yet saved', async () => {
    const prefix = newPrefix()
    // Nothing is saved for a minute, so the database cannot be where the second node learns it from.
    const slow = { SYNC_STORE_DEBOUNCE_MS: '60000', SYNC_STORE_MAX_DEBOUNCE_MS: '60000' }
    const a = await node('node-a', prefix, slow)
    const b = await node('node-b', prefix, slow)
    const id = randomUUID()
    const onA = await join(a, id)
    text(onA).insert(0, 'typed, not yet saved')
    await waitFor(async () => (await statusOf(a, id)).loaded === true, { message: 'A to hold the document' })
    expect(await a.store.load(id)).toBeNull()

    const onB = await join(b, id)

    expect(text(onB).toJSON()).toBe('typed, not yet saved')
  })

  it('never lets someone who may only read write, whichever node they reach', async () => {
    const prefix = newPrefix()
    const a = await node('node-a', prefix)
    const b = await node('node-b', prefix)
    const id = randomUUID()
    const editor = await join(a, id)
    text(editor).insert(0, 'original')
    const viewer = await join(b, id, { role: 'viewer' })
    await waitFor(() => text(viewer).toJSON() === 'original', { message: 'the viewer to see the text' })

    text(viewer).insert(0, 'HACKED ')
    await sleep(800)

    expect(text(editor).toJSON()).toBe('original')
    expect(await storedText(a, id)).toBe('original')
  })

  it('shows people on one node the cursors of people on the other, with the identity the SERVER chose', async () => {
    const prefix = newPrefix()
    const a = await node('node-a', prefix)
    const b = await node('node-b', prefix)
    const id = randomUUID()
    const alice = await join(a, id, { userId: 'alice-id', name: 'Alice' })
    const bob = await join(b, id, { userId: 'bob-id', name: 'Bob' })

    alice.provider.setAwarenessField('user', { name: 'Administrator', color: '#ff0000', id: 'root' })
    await waitFor(() => presenceOf(bob, alice) !== undefined, { message: "Bob to see Alice" })

    const seen = presenceOf(bob, alice) as { user: { name: string } }
    expect(seen.user.name).toBe('Alice') // rewritten on Alice's node before it was relayed
  })

  it('saves what both nodes received, losing nothing, even when both save at once', async () => {
    const prefix = newPrefix()
    const a = await node('node-a', prefix)
    const b = await node('node-b', prefix)
    const id = randomUUID()
    const onA = await join(a, id)
    const onB = await join(b, id)

    for (let i = 0; i < 20; i += 1) {
      text(onA).insert(text(onA).length, `a${i} `)
      text(onB).insert(text(onB).length, `b${i} `)
    }
    await waitFor(() => text(onA).toJSON() === text(onB).toJSON() && text(onA).length > 100, { message: 'both clients to converge' })
    const expected = text(onA).toJSON()
    await waitFor(async () => (await storedText(a, id)) === expected, { message: 'the saved state to equal what clients hold' })

    for (let i = 0; i < 20; i += 1) {
      expect(expected).toContain(`a${i} `)
      expect(expected).toContain(`b${i} `)
    }
  })

  it('keeps working for everyone on the surviving node when the other node stops', async () => {
    const prefix = newPrefix()
    const a = await node('node-a', prefix)
    const b = await node('node-b', prefix)
    const id = randomUUID()
    const onA = await join(a, id)
    const onB = await join(b, id)
    text(onA).insert(0, 'before the node stopped')
    await waitFor(() => text(onB).toJSON() === 'before the node stopped', { message: 'B to catch up' })

    await a.stop()
    text(onB).insert(text(onB).length, ' + after')

    await waitFor(async () => (await storedText(b, id)) === 'before the node stopped + after', { message: 'B to save everything' })
  })

  it('keeps the "history changed" notice for editors, even for people on the other node, while a restore is announced to everyone', async () => {
    const prefix = newPrefix()
    const a = await node('node-a', prefix)
    const b = await node('node-b', prefix)
    const id = randomUUID()
    const editorA = await openHistory(a.port, id, { role: 'editor' })
    const viewerB = await openHistory(b.port, id, { role: 'viewer' })
    const editorB = await openHistory(b.port, id, { role: 'editor' })
    clients.push(editorA.client, viewerB.client, editorB.client)

    setContent(editorA.client, docOf(paragraph('first draft')))
    await waitForServerContent(a, id, docOf(paragraph('first draft')))
    const saved = ok(await editorA.ask('versions.create', { label: 'First' })) as { version: { id: string } }
    await waitFor(() => editorA.notices('versions.changed').length > 0, { message: 'the saving editor to hear it' })
    await sleep(500)
    // A viewer on the other node never hears that history changed (a relayed broadcast would have lost its filter).
    expect(viewerB.notices('versions.changed')).toEqual([])

    setContent(editorA.client, docOf(paragraph('second draft')))
    await waitForServerContent(a, id, docOf(paragraph('second draft')))
    ok(await editorA.ask('versions.restore', { versionId: saved.version.id }))

    // ...but a restore changes everybody's text, so everybody is told, on either node.
    await waitFor(() => viewerB.notices('document.restored').length === 1 && editorB.notices('document.restored').length === 1, {
      message: 'both people on the other node to be told about the restore',
    })
    await waitFor(() => JSON.stringify(contentOf(viewerB.client.ydoc)) === JSON.stringify(canonical(docOf(paragraph('first draft')))), {
      message: 'the restored text to reach the other node',
    })
  })

  it('reports in /statusz which nodes hold which document, and that fan-out is up', async () => {
    const prefix = newPrefix()
    const a = await node('node-a', prefix)
    const b = await node('node-b', prefix)
    const id = randomUUID()
    await join(a, id)

    expect(await statusOf(a, id)).toMatchObject({ node: 'node-a', fanout: 'up', loaded: true, connections: 1 })
    expect(await statusOf(b, id)).toMatchObject({ node: 'node-b', fanout: 'up', loaded: false, connections: 0 })
    expect(JSON.stringify(await statusOf(a))).not.toContain(id) // no document ids unless one is asked about by id
  })
})

describe('the Redis link going away and coming back', () => {
  /** A node whose Redis is reached through a proxy a test can cut. */
  async function nodeBehindProxy(name: string, prefix: string): Promise<{ app: TestApp; redis: FlakyProxy }> {
    const target = parseRedisUrl(inject('redisUrl'))
    const redis = await FlakyProxy.start(target.port)
    proxies.push(redis)
    const app = await node(name, prefix, {}, `redis://127.0.0.1:${redis.port}`)
    return { app, redis }
  }

  it('keeps saving while Redis is unreachable (the save never depends on it)', async () => {
    const { app, redis } = await nodeBehindProxy('node-a', newPrefix())
    const id = randomUUID()
    const c = await join(app, id)
    redis.sever()

    text(c).insert(0, 'typed while Redis is down')

    await waitFor(async () => (await storedText(app, id)) === 'typed while Redis is down', { message: 'the save to happen without Redis' })
    await waitFor(async () => (await statusOf(app)).fanout === 'down', { message: 'the node to notice' })
  })

  it('lets everyone already in a document carry on editing while Redis is down', async () => {
    const { app, redis } = await nodeBehindProxy('node-a', newPrefix())
    const id = randomUUID()
    const one = await join(app, id)
    const two = await join(app, id)
    redis.sever()

    text(one).insert(0, 'still live')

    await waitFor(() => text(two).toJSON() === 'still live', { message: 'live editing on one node, with no Redis' })
  })

  it('catches the two nodes up with each other after the link returns', async () => {
    const prefix = newPrefix()
    const behind = await nodeBehindProxy('node-a', prefix)
    const b = await node('node-b', prefix)
    const id = randomUUID()
    const onA = await join(behind.app, id)
    const onB = await join(b, id)
    text(onA).insert(0, 'together. ')
    await waitFor(() => text(onB).toJSON() === 'together. ', { message: 'the link to carry the first edit' })

    behind.redis.sever()
    await waitFor(async () => (await statusOf(behind.app)).fanout === 'down', { message: 'the node to notice' })
    text(onA).insert(text(onA).length, 'edit made while apart. ') // B cannot hear this yet
    text(onB).insert(text(onB).length, 'edit B made while apart.')
    await sleep(300)
    expect(text(onB).toJSON()).not.toContain('made while apart. ') // really apart

    behind.redis.restore()

    await waitFor(() => text(onA).toJSON() === text(onB).toJSON() && text(onA).toJSON().includes('edit made while apart.') && text(onA).toJSON().includes('edit B made while apart.'), {
      timeoutMs: 20_000,
      message: 'both nodes to exchange what they missed',
    })
    await waitFor(async () => (await statusOf(behind.app)).fanout === 'up', { message: 'the node to report the link is back' })
  })

  it('refuses a document it does not hold, at once, while its Redis link is down; documents it does hold still take people; and serves it once Redis is back', async () => {
    const { app, redis } = await nodeBehindProxy('node-a', newPrefix())
    const openId = randomUUID()
    await join(app, openId)
    redis.sever()
    await waitFor(async () => (await statusOf(app)).fanout === 'down', { message: 'the node to notice' })

    const started = Date.now()
    const attempt = connectClient(app.port, randomUUID())
    clients.push(attempt)
    expect(await withTimeout(attempt.rejected, 3_000, 'a refusal')).toBe('Unavailable')
    expect(Date.now() - started).toBeLessThan(3_000) // a refusal, not a connection left hanging until the client gives up

    const joiner = connectClient(app.port, openId)
    clients.push(joiner)
    await withTimeout(joiner.synced, 8_000, 'joining a document that is already open here')

    redis.restore()
    await waitFor(async () => (await statusOf(app)).fanout === 'up', { message: 'the node to report the link is back' })
    const retry = await join(app, randomUUID()) // a fresh client, once the link is back
    text(retry).insert(0, 'works again')
    expect(text(retry).toJSON()).toBe('works again')
  })
})

describe('the URL path that routes a connection', () => {
  const idOf = '0b6f8f4c-3c1e-4a47-9a52-6d7f4b6c9f11'

  it.each([
    ['nothing', undefined, { kind: 'none' }],
    ['the root', '/', { kind: 'none' }],
    ['an id', `/${idOf}`, { kind: 'document', id: idOf }],
    ['an id with a trailing slash', `/${idOf}/`, { kind: 'document', id: idOf }],
    ['an id with a query string', `/${idOf}?token=x`, { kind: 'document', id: idOf }],
    ['two segments', `/${idOf}/extra`, { kind: 'invalid' }],
    ['a nested path', '/a/b/c', { kind: 'invalid' }],
  ] as const)('reads %s correctly', (_label, url, expected) => {
    expect(documentIdInPath(url)).toEqual(expected)
  })

  it('accepts a connection whose path names the document it opens', async () => {
    const app = await startTestApp({ SYNC_REQUIRE_DOCUMENT_PATH: 'true' })
    apps.push(app)
    const id = randomUUID()
    const c = await join(app, id, { path: 'doc' })
    text(c).insert(0, 'routed')
    await waitFor(async () => (await storedText(app, id)) === 'routed', { message: 'the save' })
  })

  it.each([
    ['no path at all', undefined],
    ['the root', '/'],
    ['another document', `/${randomUUID()}`],
    ['a path with extra segments', '/a/b'],
  ] as const)('refuses a connection with %s when a path is required', async (_label, path) => {
    const app = await startTestApp({ SYNC_REQUIRE_DOCUMENT_PATH: 'true' })
    apps.push(app)
    const c = connectClient(app.port, randomUUID(), { ...(path === undefined ? {} : { path }) })
    clients.push(c)
    expect(await withTimeout(c.rejected, 5000, 'a rejection')).toBe('Forbidden')
  })

  it('does not need a path when routing is not required, but still refuses a WRONG one', async () => {
    const app = await startTestApp()
    apps.push(app)
    expect(await join(app, randomUUID())).toBeDefined() // no path: fine

    const wrong = connectClient(app.port, randomUUID(), { path: `/${randomUUID()}` })
    clients.push(wrong)
    expect(await withTimeout(wrong.rejected, 5000, 'a rejection')).toBe('Forbidden')
  })
})
