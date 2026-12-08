import { Redis } from 'ioredis'

import type { Logger } from './logger.js'

/**
 * A subscription to one Redis pub/sub channel that turns well-formed messages into typed events.
 *
 * Two features use it (someone's access changed, a document's comments changed). What they share is
 * the hard part, so it lives here once:
 *
 *  - It does NOT wait for Redis. The service must serve documents even if Redis is down at boot;
 *    the subscription is queued and takes effect as soon as the connection is up.
 *  - A lost connection means events may have been missed. After it comes back, `'all'` is delivered,
 *    which the feature reads as "treat everything as possibly stale".
 *  - A malformed message is logged and ignored, never thrown (a thrown error inside an ioredis
 *    listener is an unhandled exception, which this service treats as fatal).
 *  - Once stopped, nothing may reach the handler: it acts on a server that is shutting down.
 */

/** `'all'` means "we may have missed events". */
export type RedisEventHandler<E> = (event: E | 'all') => void

export interface RedisEvents<E> {
  start(handler: RedisEventHandler<E>): Promise<void>
  stop(): Promise<void>
}

// After a reconnect, wait a moment before declaring "everything is stale": the library
// re-subscribes right after the connection comes back, and this guarantees any event published
// in that small gap happened BEFORE the sweep, so acting on it sees its effect.
const RESYNC_DELAY_MS = 500
const ERROR_LOG_INTERVAL_MS = 30_000

export interface RedisEventsOptions<E> {
  url: string
  channel: string
  logger: Logger
  /** Shows up in `CLIENT LIST`, which makes this connection easy to find when debugging Redis. */
  connectionName: string
  /** Names the feature in log lines: "permission events", "comment events". */
  label: string
  /** What happens, in words, to a client while this channel is down (for the outage log line). */
  outageEffect: string
  /** `undefined` for anything that is not a well-formed event. Must not throw. */
  parse: (raw: string) => E | undefined
}

export function createRedisEvents<E>(options: RedisEventsOptions<E>): RedisEvents<E> {
  const { url, channel, logger, connectionName, label, outageEffect, parse } = options
  let subscriber: Redis | undefined
  let resyncTimer: NodeJS.Timeout | undefined
  let stopped = false

  return {
    start(handler) {
      stopped = false
      const redis = new Redis(url, {
        connectionName,
        maxRetriesPerRequest: null, // keep the queued SUBSCRIBE until Redis is reachable
        retryStrategy: (attempt) => Math.min(attempt * 200, 5_000),
      })
      subscriber = redis

      let everReady = false
      let lostConnection = false
      let lastErrorLog = 0

      redis.on('ready', () => {
        if (everReady && lostConnection && !stopped) {
          logger.warn(`${label}: reconnected after an outage; treating everything as possibly stale`)
          resyncTimer = setTimeout(() => {
            if (!stopped) handler('all')
          }, RESYNC_DELAY_MS)
        }
        everReady = true
        lostConnection = false
      })
      redis.on('close', () => {
        if (everReady) lostConnection = true
      })
      redis.on('error', (err: Error) => {
        // ioredis emits an error on every failed retry; one line per interval is enough.
        const now = Date.now()
        if (now - lastErrorLog >= ERROR_LOG_INTERVAL_MS) {
          lastErrorLog = now
          logger.warn({ err: err.message }, `${label}: Redis unavailable; ${outageEffect}`)
        }
      })
      redis.on('message', (_channel: string, raw: string) => {
        if (stopped) return
        const event = parse(raw)
        if (event === undefined) {
          logger.warn(`${label}: ignoring a malformed message`)
          return
        }
        handler(event)
      })

      redis.subscribe(channel).catch((err: unknown) => {
        logger.error({ err }, `${label}: could not subscribe`)
      })
      return Promise.resolve()
    },

    stop() {
      stopped = true
      clearTimeout(resyncTimer)
      subscriber?.disconnect()
      subscriber = undefined
      return Promise.resolve()
    },
  }
}
