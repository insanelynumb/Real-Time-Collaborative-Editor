import { Redis as RedisFanout } from '@hocuspocus/extension-redis'

import type { Logger } from './logger.js'

/**
 * FAN-OUT: keeps one document in step across more than one node (ADR 0015).
 *
 * The router normally sends everybody who opens a document to the same node, so a document lives in
 * one place and none of this does any work. It exists for the moments when that stops being true: a
 * node is down and its documents move, or a node comes back and they move home, or a deploy replaces
 * nodes one at a time. For a short while the same document can be open on two nodes, and without this
 * the two copies would each accept edits the other never hears about.
 *
 * It is Hocuspocus' own Redis extension: every change is announced on a channel named after the
 * document, and a node that has the document open answers with whatever the announcer is missing. It
 * relays presence (cursors) the same way.
 */

export interface RedisConnection {
  host: string
  port: number
  options: {
    username?: string
    password?: string
    db?: number
    tls?: Record<string, never>
  }
}

/** `redis://user:pass@host:6379/2` (or `rediss://` for TLS) into the pieces the Redis client wants. */
export function parseRedisUrl(raw: string): RedisConnection {
  const url = new URL(raw)
  const db = url.pathname.length > 1 ? Number(url.pathname.slice(1)) : undefined
  return {
    host: url.hostname,
    port: url.port === '' ? 6379 : Number(url.port),
    options: {
      ...(url.username === '' ? {} : { username: decodeURIComponent(url.username) }),
      ...(url.password === '' ? {} : { password: decodeURIComponent(url.password) }),
      ...(db !== undefined && Number.isInteger(db) ? { db } : {}),
      ...(url.protocol === 'rediss:' ? { tls: {} } : {}),
    },
  }
}

export interface FanoutOptions {
  url: string
  /** Unique per node. Messages carry it so a node ignores its own echoes. */
  nodeId: string
  prefix: string
  logger: Logger
}

/** What this node knows about its link to the other nodes. */
export interface FanoutState {
  /** `'up'` when both Redis connections are ready. */
  link: 'up' | 'down'
}

export function createFanout(options: FanoutOptions): { extension: RedisFanout; state: FanoutState } {
  const { host, port, options: redisOptions } = parseRedisUrl(options.url)
  const state: FanoutState = { link: 'up' }

  const extension = new RedisFanout({
    host,
    port,
    options: {
      ...redisOptions,
      // A request that cannot reach Redis fails after a couple of quick retries instead of waiting out
      // the client's long default. Without this, opening a document while Redis is down would hang for
      // tens of seconds; with it, the connection is refused at once and the browser tries again.
      maxRetriesPerRequest: 2,
      retryStrategy: (attempt: number) => Math.min(attempt * 200, 2_000),
      connectTimeout: 2_000,
    },
    identifier: options.nodeId,
    prefix: options.prefix,
    // Never use the extension's Redis lock around saving. Our saves already merge with what is stored
    // and are serialised by a row lock in Postgres, so two nodes saving at once cannot lose anything.
    // The lock would only add a way to fail: the extension reads "Redis is down" the same as "another
    // node is saving", and then SKIPS the save, which could let a document be unloaded unsaved.
    lockTimeout: 0,
  })

  // The extension's own Redis clients. Their types come from a copy of the client library that is not
  // ours to import, so only the little we use is described here.
  interface WatchedClient {
    status: string
    on(event: 'error', listener: (err: Error) => void): unknown
    on(event: 'ready', listener: () => void): unknown
  }
  const pub = extension.pub as unknown as WatchedClient
  const sub = extension.sub as unknown as WatchedClient

  // The two connections report separately. Say "lost" once per outage, not once per failed retry.
  const watch = (name: 'publish' | 'subscribe', client: WatchedClient): void => {
    client.on('error', (err: Error) => {
      if (state.link === 'up') {
        state.link = 'down'
        options.logger.warn({ err, connection: name }, 'fan-out: lost the Redis link; documents open on one node only keep working')
      }
    })
    client.on('ready', () => {
      if (state.link === 'down' && pub.status === 'ready' && sub.status === 'ready') {
        state.link = 'up'
        options.logger.info('fan-out: the Redis link is back')
      }
    })
  }
  watch('publish', pub)
  watch('subscribe', sub)

  return { extension, state }
}
