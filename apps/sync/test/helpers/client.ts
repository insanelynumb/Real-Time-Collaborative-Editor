import { randomUUID } from 'node:crypto'

import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider'
import * as Y from 'yjs'
import { WebSocket as NodeWebSocket } from 'ws'

import type { Role } from '../../src/auth/ticket.js'
import { issuer, TEST_ORIGIN } from './tickets.js'

const SYNC_TIMEOUT_MS = 8_000

/**
 * A WebSocket that sends the given `Origin` header (or none, if `origin` is null), like a browser
 * on that page would. `ws` is used everywhere (not Node's built-in client) for two reasons: it
 * lets a test choose the Origin, and inside a jsdom test environment the built-in client is
 * handed jsdom's `Event` class, which it rejects ("must be an instance of Event").
 */
function socketSending(origin: string | null) {
  return class extends NodeWebSocket {
    constructor(address: string | URL, protocols?: string | string[]) {
      super(address, protocols, origin === null ? {} : { headers: { Origin: origin } })
      // Closing a `ws` socket that is still connecting raises an 'error' event; with no listener
      // Node turns that into an uncaught exception that fails the whole test run. (A browser's
      // WebSocket just closes quietly.) Tests destroy clients at arbitrary moments, so swallow it.
      this.on('error', () => undefined)
    }
  }
}

export interface TestClient {
  ydoc: Y.Doc
  provider: HocuspocusProvider
  /** Resolves when the first sync with the server has completed. */
  synced: Promise<void>
  /** Resolves with the rejection reason if the server refuses this client. */
  rejected: Promise<string>
  /** Resolves with the scope the server granted: 'read-write' or 'readonly'. */
  authenticated: Promise<string>
  /** How many times the WebSocket has been closed so far (by either side). */
  disconnects(): number
  /** Says what this client saw (so a flaky connect is diagnosable). */
  trail(): string
  destroy(): void
}

export interface ConnectOptions {
  ydoc?: Y.Doc
  /**
   * Retry quickly (tens of milliseconds) after a dropped connection. Defaults to TRUE: tests
   * must not depend on production's much longer backoff, or one transient hiccup on a client's
   * first connection attempt would exceed a test's timeout.
   */
  fastReconnect?: boolean
  /** The role in the ticket the client presents. Default 'editor'. */
  role?: Role
  userId?: string
  name?: string
  /**
   * Replace how the client obtains its ticket. By default it mints a fresh valid one on every
   * (re)connect, exactly like the web app asks Django for a new ticket each time.
   */
  token?: () => Promise<string>
  /** The Origin the browser would send. `null` sends none. Default: the allowed test origin. */
  origin?: string | null
  /** Called with every stateless message the server sends this client. */
  onStateless?: (payload: string) => void
  /** Batch outgoing messages into windows of this many ms (what the web app does). Default: send each one at once. */
  flushDelay?: number
  /** The URL path to connect with. The word `'doc'` means `/<document id>`, as the router expects; anything else is used as is. Default: none. */
  path?: string
}

/** A real Hocuspocus provider talking to a real server over a real WebSocket. */
export function connectClient(
  port: number,
  documentName: string,
  {
    ydoc = new Y.Doc(),
    fastReconnect = true,
    role = 'editor',
    userId = `user-${randomUUID()}`,
    name = 'Test User',
    token,
    origin = TEST_ORIGIN,
    onStateless,
    flushDelay,
    path,
  }: ConnectOptions = {},
): TestClient {
  let onSynced!: () => void
  let onRejected!: (reason: string) => void
  let onAuthenticated!: (scope: string) => void
  // `synced` fails (instead of hanging until the whole test times out) if the first sync takes
  // implausibly long, and says what the client saw. A silent hang is undiagnosable.
  let syncTimer: NodeJS.Timeout | undefined
  const synced = new Promise<void>((resolve, reject) => {
    onSynced = () => {
      clearTimeout(syncTimer)
      resolve()
    }
    syncTimer = setTimeout(
      () => reject(new Error(`client did not sync within ${SYNC_TIMEOUT_MS}ms\n  client trail:\n  ${trail()}`)),
      SYNC_TIMEOUT_MS,
    )
  })
  synced.catch(() => undefined) // a test that never awaits it must not cause an unhandled rejection
  const rejected = new Promise<string>((resolve) => (onRejected = resolve))
  const authenticated = new Promise<string>((resolve) => (onAuthenticated = resolve))
  const url = `ws://127.0.0.1:${port}${path === undefined ? '' : path === 'doc' ? `/${documentName}` : path}`
  const WebSocketPolyfill = socketSending(origin)

  const handlers = {
    name: documentName,
    document: ydoc,
    token: token ?? (() => issuer.mint({ documentId: documentName, role, userId, name })),
    onSynced: () => onSynced(),
    onAuthenticationFailed: ({ reason }: { reason: string }) => onRejected(reason),
    onAuthenticated: ({ scope }: { scope: string }) => onAuthenticated(scope),
    ...(onStateless ? { onStateless: ({ payload }: { payload: string }) => onStateless(payload) } : {}),
    ...(flushDelay === undefined ? {} : { flushDelay }),
  }

  // A provider that is handed its own socket does NOT attach itself (only a provider that
  // creates its own socket does), and `provider.connect()` / `disconnect()` become
  // deprecated no-ops. So: attach explicitly, and destroy the socket we created ourselves.
  const socket = fastReconnect
    ? new HocuspocusProviderWebsocket({
        url,
        delay: 20,
        minDelay: 10,
        maxDelay: 100,
        factor: 1.5,
        jitter: true,
        maxAttempts: 0, // never give up
        WebSocketPolyfill,
      })
    : undefined
  const provider = new HocuspocusProvider(
    socket ? { ...handlers, websocketProvider: socket } : { ...handlers, url, ...{ WebSocketPolyfill } },
  )
  if (socket) provider.attach()

  let disconnects = 0
  const websocket = provider.configuration.websocketProvider
  websocket.on('disconnect', () => (disconnects += 1))

  const startedAt = Date.now()
  const events: string[] = []
  const note = (text: string) => events.push(`+${Date.now() - startedAt}ms ${text}`)
  websocket.on('status', ({ status }: { status: string }) => note(`socket ${status}`))
  websocket.on('open', () => note('socket open'))
  websocket.on('close', ({ event }: { event?: { code?: number; reason?: string } }) =>
    note(`socket close ${event?.code ?? '?'} ${event?.reason ?? ''}`),
  )
  provider.on('authenticated', ({ scope }: { scope: string }) => note(`authenticated ${scope}`))
  provider.on('authenticationFailed', ({ reason }: { reason: string }) => note(`auth failed: ${reason}`))
  provider.on('synced', () => note('synced'))
  const trail = () => `document ${documentName}\n    ${events.join('\n    ')}`

  return {
    ydoc,
    provider,
    synced,
    rejected,
    authenticated,
    disconnects: () => disconnects,
    trail,
    destroy() {
      clearTimeout(syncTimer)
      provider.destroy()
      socket?.destroy()
      ydoc.destroy()
    },
  }
}

/** Poll until `predicate` is true, or fail with a clear message. */
export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  { timeoutMs = 10_000, intervalMs = 25, message = 'condition' } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${message}`)
}

/** Reject if `promise` does not settle in time, instead of hanging a test. */
export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out: ${message}`)), ms)),
  ])
}
