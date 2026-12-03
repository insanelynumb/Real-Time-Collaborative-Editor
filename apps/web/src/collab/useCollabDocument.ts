import { HocuspocusProvider, type WebSocketStatus } from '@hocuspocus/provider'
import { useCallback, useEffect, useState } from 'react'
import * as Y from 'yjs'

import { ApiError } from '../api/client.ts'
import { requestTicket } from '../api/endpoints.ts'
import { SYNC_URL } from '../config.ts'

export type ConnectionStatus = `${WebSocketStatus}`

/** Why the document cannot be (re)opened right now, in terms the UI can act on. */
export type AccessProblem =
  /** There is no signed-in session (it expired, or you signed out in another tab). */
  | 'login-required'
  /** The document is gone, or your access to it was removed. */
  | 'no-access'
  /** We could not check right now (network, server error, rate limit). Trying again may work. */
  | 'unavailable'

export function classifyTicketError(error: unknown): AccessProblem {
  if (error instanceof ApiError) {
    if (error.status === 401) return 'login-required'
    if (error.status === 403 || error.status === 404) return 'no-access'
  }
  return 'unavailable'
}

/** The sync service refused the connection with a reason; map the ones we understand. */
export function classifyRejection(reason: string): AccessProblem | null {
  if (reason === 'Forbidden') return 'no-access'
  if (reason === 'Unavailable') return 'unavailable'
  return null
}

export interface CollabDocument {
  ydoc: Y.Doc | null
  provider: HocuspocusProvider | null
  status: ConnectionStatus
  /** True once the first sync finished: the document is loaded and the editor may mount. It stays true if the connection later drops, because the user can keep editing. */
  synced: boolean
  /** Local changes the server has not acknowledged yet. */
  hasUnsyncedChanges: boolean
  /**
   * What the SERVER granted this connection: true = it will drop every change we send.
   * `null` until the server has answered. This, not the role the page was first shown, is the truth:
   * it can change mid-session when the owner changes someone's role.
   */
  readOnly: boolean | null
  /** Set when we could not get in, or were put out. */
  problem: AccessProblem | null
  /** Set if the server refused this client; the value is the server's raw reason. */
  rejectedReason: string | null
  /** Try to connect again, keeping the local document (and any edits made while offline). */
  retry: () => void
}

interface Live {
  provider: HocuspocusProvider | null
  status: ConnectionStatus
  synced: boolean
  hasUnsyncedChanges: boolean
  readOnly: boolean | null
  problem: AccessProblem | null
  rejectedReason: string | null
}

const INITIAL: Live = {
  provider: null,
  status: 'connecting',
  synced: false,
  hasUnsyncedChanges: false,
  readOnly: null,
  problem: null,
  rejectedReason: null,
}

/**
 * Open a collaborative document: a Yjs document plus the provider that syncs it with the
 * server. Everything is torn down when `documentId` changes or the component unmounts.
 *
 * The provider is given a `token` FUNCTION, which it calls on every connect and reconnect. That
 * function asks the API for a brand-new 60-second ticket each time, so tickets are always fresh,
 * and a person whose access was removed is refused at that step.
 *
 * Two things are deliberately separate:
 *  - the Y.Doc lives as long as the page does (it holds the user's work, including edits made
 *    while offline), and
 *  - the provider (the network side) is replaced on `retry()`. A new provider re-syncs the SAME
 *    document, and the CRDT merges whatever happened in the meantime.
 *
 * Do not call provider.disconnect() immediately followed by provider.connect(): in the same tick
 * that leaves the provider stuck disconnected (measured while testing). Retrying replaces the
 * provider instead.
 */
export function useCollabDocument(documentId: string): CollabDocument {
  const [ydoc, setYdoc] = useState<Y.Doc | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [live, setLive] = useState<Live>(INITIAL)

  useEffect(() => {
    const doc = new Y.Doc()
    // Synchronising React state with an external system (a Yjs document) is what effects are for.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setYdoc(doc)
    return () => doc.destroy()
  }, [documentId])

  useEffect(() => {
    if (ydoc === null) return

    // React StrictMode runs effects twice in development: this effect runs, is cleaned up,
    // then runs again. A destroyed provider may still deliver a late event, so each run has
    // its own flag and ignores events once it has been cleaned up.
    let active = true
    const update = (patch: Partial<Live>) => {
      if (active) setLive((current) => ({ ...current, ...patch }))
    }

    // The latest reason we know of for not being let in (the ticket request and the server's own
    // refusal each report one).
    let lastProblem: AccessProblem | null = null
    let destroyed = false
    const stop = () => {
      if (!destroyed) {
        destroyed = true
        provider.destroy()
      }
    }

    const provider = new HocuspocusProvider({
      url: SYNC_URL,
      name: documentId,
      document: ydoc,
      token: async () => {
        try {
          const ticket = await requestTicket(documentId)
          lastProblem = null
          update({ problem: null })
          return ticket.ticket
        } catch (error) {
          lastProblem = classifyTicketError(error)
          update({ problem: lastProblem })
          throw error // the provider reports it as an authentication failure
        }
      },
      onStatus: ({ status }) => update({ status }),
      onSynced: ({ state }) => {
        if (state) update({ synced: true })
      },
      onUnsyncedChanges: ({ number }) => update({ hasUnsyncedChanges: number > 0 }),
      onAuthenticated: ({ scope }) => {
        lastProblem = null
        update({ readOnly: scope === 'readonly', rejectedReason: null, problem: null })
      },
      onAuthenticationFailed: ({ reason }) => {
        lastProblem = classifyRejection(reason) ?? lastProblem
        update({ rejectedReason: reason, problem: lastProblem })
        // The provider reconnects forever, and every attempt would ask for a new ticket only to be
        // refused again. When the answer is a definite "no" (not a "could not check right now"),
        // stop: asking again changes nothing, and the page's "Try again" starts a fresh provider.
        // The Y.Doc is NOT destroyed, so nothing the user typed is lost.
        if (lastProblem !== null && lastProblem !== 'unavailable') setTimeout(stop, 0)
      },
    })
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLive((current) => ({ ...current, provider, status: 'connecting', rejectedReason: null, problem: null }))

    return () => {
      active = false
      stop()
    }
  }, [ydoc, documentId, attempt])

  const retry = useCallback(() => setAttempt((count) => count + 1), [])

  return { ydoc, retry, ...live }
}
