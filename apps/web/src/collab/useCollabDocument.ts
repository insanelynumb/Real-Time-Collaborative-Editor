import { HocuspocusProvider, type WebSocketStatus } from '@hocuspocus/provider'
import { useEffect, useState } from 'react'
import * as Y from 'yjs'

import { SYNC_URL } from '../config.ts'

export type ConnectionStatus = `${WebSocketStatus}`

export interface CollabDocument {
  ydoc: Y.Doc | null
  provider: HocuspocusProvider | null
  status: ConnectionStatus
  /** True once the first sync finished: the document is loaded and the editor may mount. It stays true if the connection later drops, because the user can keep editing. */
  synced: boolean
  /** Local changes the server has not acknowledged yet. */
  hasUnsyncedChanges: boolean
  /** Set if the server refused this client; the value is the server's reason. */
  rejectedReason: string | null
}

const INITIAL: CollabDocument = {
  ydoc: null,
  provider: null,
  status: 'connecting',
  synced: false,
  hasUnsyncedChanges: false,
  rejectedReason: null,
}

/**
 * Open a collaborative document: a Yjs document plus the provider that syncs it with the
 * server. Everything is torn down when `documentId` changes or the component unmounts.
 *
 * Note the provider is created with its DEFAULT, self-managed socket. Do not call
 * provider.disconnect() immediately followed by provider.connect(): in the same tick that
 * leaves the provider stuck disconnected (measured while testing).
 */
export function useCollabDocument(documentId: string): CollabDocument {
  const [state, setState] = useState<CollabDocument>(INITIAL)

  useEffect(() => {
    // React StrictMode runs effects twice in development: this effect runs, is cleaned up,
    // then runs again. A destroyed provider may still deliver a late event, so each run has
    // its own flag and ignores events once it has been cleaned up.
    let active = true
    const update = (patch: Partial<CollabDocument>) => {
      if (active) setState((current) => ({ ...current, ...patch }))
    }

    const ydoc = new Y.Doc()
    const provider = new HocuspocusProvider({
      url: SYNC_URL,
      name: documentId,
      document: ydoc,
      onStatus: ({ status }) => update({ status }),
      onSynced: ({ state: synced }) => update({ synced }),
      onUnsyncedChanges: ({ number }) => update({ hasUnsyncedChanges: number > 0 }),
      onAuthenticationFailed: ({ reason }) => update({ rejectedReason: reason }),
    })
    // Synchronising React state with an external system (a WebSocket) is exactly what effects are for.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setState({ ...INITIAL, ydoc, provider })

    return () => {
      active = false
      provider.destroy()
      ydoc.destroy()
    }
  }, [documentId])

  return state
}
