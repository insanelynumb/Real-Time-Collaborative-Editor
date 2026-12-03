import { randomUUID } from 'node:crypto'

import { Redis } from 'ioredis'
import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest'

import { createLogger } from '../src/logger.js'
import {
  createRedisPermissionEvents,
  parsePermissionMessage,
  type PermissionEvent,
  type PermissionEvents,
} from '../src/permissions.js'
import { waitFor } from './helpers/client.js'

describe('parsePermissionMessage', () => {
  const documentId = randomUUID()

  it('accepts a person-specific event and an everyone event', () => {
    expect(parsePermissionMessage(JSON.stringify({ documentId, userId: 'u1' }))).toEqual({ documentId, userId: 'u1' })
    expect(parsePermissionMessage(JSON.stringify({ documentId, userId: null }))).toEqual({ documentId, userId: null })
  })

  it.each([
    ['not JSON', 'hello'],
    ['an array', '[]'],
    ['a missing document id', JSON.stringify({ userId: 'u1' })],
    ['a missing user (it must be explicit: null means everyone)', JSON.stringify({ documentId })],
    ['a non-canonical document id', JSON.stringify({ documentId: documentId.toUpperCase(), userId: null })],
    ['a path-like document id', JSON.stringify({ documentId: '../x', userId: null })],
    ['an empty user id', JSON.stringify({ documentId, userId: '' })],
    ['a numeric user id', JSON.stringify({ documentId, userId: 5 })],
  ])('ignores %s', (_label, raw) => {
    expect(parsePermissionMessage(raw)).toBeUndefined()
  })
})

// These talk to a real Redis (`make infra-up`; a service container in CI).
describe('the Redis subscriber', () => {
  const url = inject('redisUrl')
  const logger = createLogger('silent')
  let channel: string
  let name: string
  let publisher: Redis
  let source: PermissionEvents
  let received: Array<PermissionEvent | 'all'>

  beforeEach(async () => {
    channel = `test:${randomUUID()}`
    name = `test-${randomUUID()}`
    received = []
    publisher = new Redis(url)
    source = createRedisPermissionEvents({ url, channel, logger, connectionName: name })
    await source.start((event) => received.push(event))
    // The subscription is made asynchronously; wait until Redis reports it before publishing.
    await waitFor(async () => Number((await publisher.pubsub('NUMSUB', channel))[1]) >= 1, {
      message: 'the subscription to be active',
    })
  })

  afterEach(async () => {
    await source.stop()
    publisher.disconnect()
  })

  it('delivers an event published by Django', async () => {
    const documentId = randomUUID()

    await publisher.publish(channel, JSON.stringify({ documentId, userId: 'u1' }))
    await publisher.publish(channel, JSON.stringify({ documentId, userId: null }))

    await waitFor(() => received.length === 2, { message: 'both events' })
    expect(received).toEqual([
      { documentId, userId: 'u1' },
      { documentId, userId: null },
    ])
  })

  it('ignores a malformed message and keeps working', async () => {
    const documentId = randomUUID()

    await publisher.publish(channel, 'garbage')
    await publisher.publish(channel, JSON.stringify({ documentId: 'nope', userId: null }))
    await publisher.publish(channel, JSON.stringify({ documentId, userId: null }))

    await waitFor(() => received.length === 1, { message: 'the valid event' })
    expect(received).toEqual([{ documentId, userId: null }])
  })

  it('stops delivering after stop()', async () => {
    await source.stop()

    await publisher.publish(channel, JSON.stringify({ documentId: randomUUID(), userId: null }))
    await new Promise((resolve) => setTimeout(resolve, 200))

    expect(received).toEqual([])
  })

  it('treats a lost connection as "we may have missed events" and recovers', async () => {
    const list = String(await publisher.call('CLIENT', 'LIST', 'TYPE', 'pubsub'))
    const line = list.split('\n').find((entry) => entry.includes(`name=${name}`))
    const id = /\bid=(\d+)/.exec(line ?? '')?.[1]
    expect(id, 'the subscriber connection should be visible in CLIENT LIST').toBeDefined()

    await publisher.call('CLIENT', 'KILL', 'ID', id!) // cut exactly this subscriber, like a Redis blip

    await waitFor(() => received.includes('all'), { timeoutMs: 8_000, message: 'the "re-check everything" signal' })

    // ...and it has re-subscribed, so later events still arrive.
    await waitFor(async () => Number((await publisher.pubsub('NUMSUB', channel))[1]) >= 1, {
      message: 'the subscription to be restored',
    })
    const documentId = randomUUID()
    await publisher.publish(channel, JSON.stringify({ documentId, userId: 'u2' }))
    await waitFor(() => received.some((event) => event !== 'all' && event.documentId === documentId), {
      message: 'an event published after recovery',
    })
  })
})

describe('when Redis is not reachable', () => {
  it('starts without waiting, so the service can serve documents anyway, and stops cleanly', async () => {
    const source = createRedisPermissionEvents({
      url: 'redis://127.0.0.1:9', // nothing listens on the discard port
      channel: 'unused',
      logger: createLogger('silent'),
    })

    const started = Date.now()
    await source.start(() => undefined)
    expect(Date.now() - started).toBeLessThan(500)

    await source.stop()
  })
})
