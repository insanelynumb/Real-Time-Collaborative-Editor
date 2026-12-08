import { randomUUID } from 'node:crypto'

import { Redis } from 'ioredis'
import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest'

import type { Role } from '../src/auth/ticket.js'
import {
  COMMENTS_CHANGED,
  createRedisCommentEvents,
  mayHearAboutComments,
  parseCommentMessage,
  type CommentEvent,
  type CommentEvents,
} from '../src/comments.js'
import type { ConnectionContext } from '../src/context.js'
import { createLogger } from '../src/logger.js'
import { startTestApp, type TestApp } from './helpers/app.js'
import { connectClient, waitFor, type TestClient } from './helpers/client.js'

describe('parseCommentMessage', () => {
  const documentId = randomUUID()

  it('accepts a well-formed event, and ignores any extra fields rather than passing them on', () => {
    expect(parseCommentMessage(JSON.stringify({ documentId }))).toEqual({ documentId })
    expect(parseCommentMessage(JSON.stringify({ documentId, body: 'secret', userId: 'u1' }))).toEqual({ documentId })
  })

  it.each([
    ['not JSON', 'hello'],
    ['an array', '[]'],
    ['null', 'null'],
    ['a missing document id', '{}'],
    ['a non-canonical document id', JSON.stringify({ documentId: documentId.toUpperCase() })],
    ['a path-like document id', JSON.stringify({ documentId: '../x' })],
    ['a numeric document id', JSON.stringify({ documentId: 5 })],
  ])('ignores %s', (_label, raw) => {
    expect(parseCommentMessage(raw)).toBeUndefined()
  })
})

describe('mayHearAboutComments', () => {
  const context = (role: Role, userId = 'user-1') => ({ role, user: { id: userId, name: 'N' } }) as unknown as ConnectionContext

  it.each([
    ['viewer', false],
    ['commenter', true],
    ['editor', true],
    ['owner', true],
  ] as const)('a %s: %s', (role, expected) => {
    expect(mayHearAboutComments(context(role))).toBe(expected)
  })

  it('never tells a link visitor, whatever role the link gives them (they have no account to comment with)', () => {
    expect(mayHearAboutComments(context('editor', 'anon:abc123'))).toBe(false)
  })

  it('never tells a connection that has no context at all', () => {
    expect(mayHearAboutComments(undefined)).toBe(false)
  })
})

// These talk to a real Redis (`make infra-up`; a service container in CI).
describe('the Redis subscriber for comment events', () => {
  const url = inject('redisUrl')
  const logger = createLogger('silent')
  let channel: string
  let publisher: Redis
  let source: CommentEvents
  let received: Array<CommentEvent | 'all'>

  beforeEach(async () => {
    channel = `test:${randomUUID()}`
    received = []
    publisher = new Redis(url)
    source = createRedisCommentEvents({ url, channel, logger, connectionName: `test-${randomUUID()}` })
    await source.start((event) => received.push(event))
    await waitFor(async () => Number((await publisher.pubsub('NUMSUB', channel))[1]) >= 1, {
      message: 'the subscription to be active',
    })
  })

  afterEach(async () => {
    await source.stop()
    publisher.disconnect()
  })

  it('delivers what Django publishes', async () => {
    const documentId = randomUUID()
    await publisher.publish(channel, JSON.stringify({ documentId }))
    await waitFor(() => received.length === 1, { message: 'the event' })
    expect(received).toEqual([{ documentId }])
  })

  it('ignores a malformed message and keeps working', async () => {
    const documentId = randomUUID()
    await publisher.publish(channel, 'garbage')
    await publisher.publish(channel, JSON.stringify({ documentId: 'nope' }))
    await publisher.publish(channel, JSON.stringify({ documentId }))
    await waitFor(() => received.length === 1, { message: 'the valid event' })
    expect(received).toEqual([{ documentId }])
  })

  it('does not hear the permission channel: the two features cannot be confused', async () => {
    const other = `test:${randomUUID()}`
    await publisher.publish(other, JSON.stringify({ documentId: randomUUID() }))
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(received).toEqual([])
  })
})

describe('telling the right connections', () => {
  let app: TestApp | undefined
  const clients: TestClient[] = []
  const heard = new Map<TestClient, string[]>()

  async function join(id: string, role: Role, userId?: string): Promise<TestClient> {
    if (!app) throw new Error('start the app first')
    const messages: string[] = []
    const client = connectClient(app.port, id, {
      role,
      onStateless: (payload) => messages.push(payload),
      ...(userId === undefined ? {} : { userId }),
    })
    clients.push(client)
    heard.set(client, messages)
    await client.synced
    await client.authenticated
    return client
  }
  const notices = (client: TestClient) => (heard.get(client) ?? []).filter((m) => m.includes('comments.changed'))
  const pause = () => new Promise((resolve) => setTimeout(resolve, 200))

  afterEach(async () => {
    clients.splice(0).forEach((client) => client.destroy())
    heard.clear()
    await app?.stop()
    app = undefined
  })

  it('tells commenters, editors and owners (and only them) that the comments changed', async () => {
    app = await startTestApp()
    const id = randomUUID()
    const viewer = await join(id, 'viewer')
    const commenter = await join(id, 'commenter')
    const editor = await join(id, 'editor')
    const owner = await join(id, 'owner')
    const visitor = await join(id, 'editor', 'anon:a1b2c3')

    app.announceComments({ documentId: id })
    await waitFor(() => [commenter, editor, owner].every((c) => notices(c).length === 1), { message: 'the notices' })
    await pause()

    expect(notices(viewer)).toEqual([])
    expect(notices(visitor)).toEqual([])
    for (const eligible of [commenter, editor, owner]) expect(notices(eligible)).toEqual([COMMENTS_CHANGED])
  })

  it('sends nothing but the fact that something changed: no document id, no names, no text', async () => {
    app = await startTestApp()
    const id = randomUUID()
    const commenter = await join(id, 'commenter')

    app.announceComments({ documentId: id })
    await waitFor(() => notices(commenter).length === 1, { message: 'the notice' })

    expect(JSON.parse(notices(commenter)[0] ?? '')).toEqual({ type: 'comments.changed' })
    expect(notices(commenter)[0]).not.toContain(id)
  })

  it('tells only the people who have THAT document open', async () => {
    app = await startTestApp()
    const here = randomUUID()
    const elsewhere = randomUUID()
    const inside = await join(here, 'editor')
    const outside = await join(elsewhere, 'editor')

    app.announceComments({ documentId: here })
    await waitFor(() => notices(inside).length === 1, { message: 'the notice' })
    await pause()

    expect(notices(outside)).toEqual([])
  })

  it('tells every open document after a Redis outage (we may have missed changes)', async () => {
    app = await startTestApp()
    const first = await join(randomUUID(), 'commenter')
    const second = await join(randomUUID(), 'owner')
    const viewer = await join(randomUUID(), 'viewer')

    app.announceComments('all')
    await waitFor(() => notices(first).length === 1 && notices(second).length === 1, { message: 'both notices' })
    await pause()

    expect(notices(viewer)).toEqual([])
  })

  it('does nothing, and does not fail, for a document nobody has open', async () => {
    app = await startTestApp()
    const client = await join(randomUUID(), 'editor')

    expect(() => app?.announceComments({ documentId: randomUUID() })).not.toThrow()
    await pause()

    expect(notices(client)).toEqual([])
  })

  it('keeps coexisting with the other stateless messages on the same connection', async () => {
    app = await startTestApp()
    const client = await join(randomUUID(), 'editor')

    app.announceComments({ documentId: [...app.app.server.hocuspocus.documents.keys()][0] ?? '' })
    await waitFor(() => notices(client).length === 1, { message: 'the notice' })

    // The presence message sent when the connection was made is still there, and nothing broke.
    expect((heard.get(client) ?? []).some((m) => m.includes('presence.self'))).toBe(true)
  })
})
