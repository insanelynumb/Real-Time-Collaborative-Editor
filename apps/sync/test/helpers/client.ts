import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider'
import * as Y from 'yjs'
import { WebSocket as NodeWebSocket } from 'ws'

/**
 * Inside a jsdom test environment the global WebSocket is Node's built-in client being handed
 * jsdom's `Event` class, which it rejects ("must be an instance of Event"). `ws` has no such
 * mismatch, so DOM-based tests give the provider that implementation instead.
 */
const socketImplementation = 'document' in globalThis ? { WebSocketPolyfill: NodeWebSocket } : {}

export interface TestClient {
  ydoc: Y.Doc
  provider: HocuspocusProvider
  /** Resolves when the first sync with the server has completed. */
  synced: Promise<void>
  /** Resolves with the rejection reason if the server refuses this client. */
  rejected: Promise<string>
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
}

/** A real Hocuspocus provider talking to a real server over a real WebSocket. */
export function connectClient(
  port: number,
  documentName: string,
  { ydoc = new Y.Doc(), fastReconnect = true }: ConnectOptions = {},
): TestClient {
  let onSynced!: () => void
  let onRejected!: (reason: string) => void
  const synced = new Promise<void>((resolve) => (onSynced = resolve))
  const rejected = new Promise<string>((resolve) => (onRejected = resolve))
  const url = `ws://127.0.0.1:${port}`

  const handlers = {
    name: documentName,
    document: ydoc,
    token: 'test-token',
    onSynced: () => onSynced(),
    onAuthenticationFailed: ({ reason }: { reason: string }) => onRejected(reason),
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
        ...socketImplementation,
      })
    : undefined
  const provider = new HocuspocusProvider(
    socket ? { ...handlers, websocketProvider: socket } : { ...handlers, url, ...socketImplementation },
  )
  if (socket) provider.attach()

  return {
    ydoc,
    provider,
    synced,
    rejected,
    destroy() {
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
