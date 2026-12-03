import { Redis } from 'ioredis'
import { z } from 'zod'

import { isDocumentId } from './document-id.js'
import type { Logger } from './logger.js'

/** Someone's access to a document changed. `userId: null` means everyone on the document. */
export interface PermissionEvent {
  documentId: string
  userId: string | null
}

/** `'all'` means "we may have missed events: treat every connection as stale". */
export type PermissionHandler = (event: PermissionEvent | 'all') => void

/** Where permission changes come from. An interface so tests can use an in-memory source. */
export interface PermissionEvents {
  start(handler: PermissionHandler): Promise<void>
  stop(): Promise<void>
}

const messageSchema = z.object({
  documentId: z.string().refine(isDocumentId),
  userId: z.string().min(1).max(200).nullable(),
})

/** Parse a raw Redis message; `undefined` for anything that is not a well-formed event. */
export function parsePermissionMessage(raw: string): PermissionEvent | undefined {
  try {
    const parsed = messageSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

// After a reconnect, wait a moment before declaring "everything is stale": the library
// re-subscribes right after the connection comes back, and this guarantees any event published
// in that small gap happened BEFORE the sweep, so re-authenticating sees its effect.
const RESYNC_DELAY_MS = 500
const ERROR_LOG_INTERVAL_MS = 30_000

export function createRedisPermissionEvents(options: {
  url: string
  channel: string
  logger: Logger
  /** Shows up in `CLIENT LIST`, which makes this connection easy to find when debugging Redis. */
  connectionName?: string
}): PermissionEvents {
  const { url, channel, logger, connectionName = 'collab-sync-permissions' } = options
  let subscriber: Redis | undefined
  let resyncTimer: NodeJS.Timeout | undefined
  // Closing a connection takes a moment, and a message can still arrive in that gap. Once we are
  // stopped nothing may reach the handler: it acts on a server that is shutting down.
  let stopped = false

  return {
    // Does NOT wait for Redis: the service must serve documents even if Redis is down at boot.
    // The subscription is queued and takes effect as soon as the connection is up.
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
          logger.warn('permission events: reconnected after an outage; re-checking every connection')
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
          logger.warn(
            { err: err.message },
            'permission events: Redis unavailable; access changes apply at the next connection refresh',
          )
        }
      })
      redis.on('message', (_channel: string, raw: string) => {
        if (stopped) return
        const event = parsePermissionMessage(raw)
        if (event === undefined) {
          logger.warn('permission events: ignoring a malformed message')
          return
        }
        handler(event)
      })

      redis.subscribe(channel).catch((err: unknown) => {
        logger.error({ err }, 'permission events: could not subscribe')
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
