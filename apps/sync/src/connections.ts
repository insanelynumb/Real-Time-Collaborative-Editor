import type { Hocuspocus } from '@hocuspocus/server'

import type { ConnectionContext } from './context.js'

/** WebSocket close codes in the application range (4000-4999). */
export const CLOSE_RESET = { code: 4205, reason: 'Reset Connection' } as const
export const CLOSE_TOO_MANY_MESSAGES = { code: 4429, reason: 'Too Many Requests' } as const

export type Scope = 'all' | { documentId: string; userId: string | null }

/**
 * Close the WebSocket of every matching connection. The client's provider reconnects by itself
 * and fetches a fresh ticket, so the people who still have access are back within about a second
 * (and with their NEW role), and the ones who lost it are refused at the ticket step.
 *
 * We close the underlying socket rather than calling `connection.close()`: the latter only tells
 * the client "this document is closed" over a socket that stays open, and a client that has not
 * been told to reconnect just sits there. (The web app opens exactly one socket per document, so
 * closing the socket affects only the intended document.)
 *
 * `userId: null` means everyone on that document.
 */
export function dropConnections(
  hocuspocus: Hocuspocus,
  scope: Scope,
  close: { code: number; reason: string } = CLOSE_RESET,
): number {
  const documents =
    scope === 'all'
      ? [...hocuspocus.documents.values()]
      : [hocuspocus.documents.get(scope.documentId)].filter((document) => document !== undefined)

  let closed = 0
  for (const document of documents) {
    for (const connection of document.getConnections()) {
      const context = connection.context as ConnectionContext | undefined
      if (scope !== 'all' && scope.userId !== null && context?.user.id !== scope.userId) continue
      connection.webSocket.close(close.code, close.reason)
      closed += 1
    }
  }
  return closed
}

/** Close connections that have outlived their deadline (see `SYNC_MAX_CONNECTION_AGE_SECONDS`). */
export function dropExpiredConnections(hocuspocus: Hocuspocus, now: number): number {
  let closed = 0
  for (const document of hocuspocus.documents.values()) {
    for (const connection of document.getConnections()) {
      const context = connection.context as ConnectionContext | undefined
      if (context !== undefined && context.deadlineAt <= now) {
        connection.webSocket.close(CLOSE_RESET.code, CLOSE_RESET.reason)
        closed += 1
      }
    }
  }
  return closed
}
