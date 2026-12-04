import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useState } from 'react'

import { HistoryClient, HistoryError, type HistoryTransport } from './client.ts'
import type { Version } from './protocol.ts'

export const versionKeys = {
  list: (documentId: string) => ['versions', documentId] as const,
  content: (documentId: string, versionId: string) => ['versions', documentId, versionId] as const,
}

/**
 * The history client for a connection. Creating it has no side effects (React may render twice and
 * throw the first copy away); it only listens to the connection once something uses it, and stops
 * when the page goes away.
 */
export function useHistoryClient(provider: HistoryTransport | null, connected: boolean): HistoryClient | null {
  const client = useMemo(() => (provider === null ? null : new HistoryClient(provider)), [provider])

  useEffect(() => () => client?.detach(), [client])

  // Answers to requests sent on a connection that has dropped will never arrive: fail them now, so
  // nothing sits on "Saving…" for as long as the timeout.
  useEffect(() => {
    if (!connected) client?.cancelAll('offline')
  }, [connected, client])

  return client
}

export interface RestoredNotice {
  by: string
  capturedAt: string
}

/** The last "someone restored the document" announcement, until it is dismissed. Heard by every role. */
export function useRestoreNotice(client: HistoryClient | null): { notice: RestoredNotice | null; dismiss: () => void } {
  const [notice, setNotice] = useState<RestoredNotice | null>(null)

  useEffect(() => {
    if (client === null) return
    return client.onNotice((incoming) => {
      if (incoming.type === 'document.restored') setNotice({ by: incoming.by, capturedAt: incoming.capturedAt })
    })
  }, [client])

  const dismiss = useCallback(() => setNotice(null), [])
  return { notice, dismiss }
}

export interface VersionHistory {
  /** `null` until the first list has arrived. */
  versions: Version[] | null
  loading: boolean
  /** Why the list could not be loaded, if it could not. */
  error: HistoryError | null
  refresh: () => void
}

/** How long to wait after "the history changed" before asking again, so a burst of changes is one request. */
const REFRESH_DELAY_MS = 250

function asHistoryError(error: unknown): HistoryError | null {
  if (error === null || error === undefined) return null
  return error instanceof HistoryError ? error : new HistoryError('unavailable')
}

/**
 * The version list for the open panel: loaded when the panel opens (and whenever the connection comes
 * back), and reloaded when anyone saves, restores or deletes a version.
 */
export function useVersionHistory(
  documentId: string,
  client: HistoryClient | null,
  connected: boolean,
  active: boolean,
): VersionHistory {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: versionKeys.list(documentId),
    queryFn: () => (client === null ? Promise.reject(new HistoryError('offline')) : client.list()),
    enabled: active && connected && client !== null,
    retry: false,
    gcTime: 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })

  useEffect(() => {
    if (!active || client === null) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const stop = client.onNotice((notice) => {
      if (notice.type !== 'versions.changed') return
      clearTimeout(timer)
      timer = setTimeout(() => void queryClient.invalidateQueries({ queryKey: versionKeys.list(documentId) }), REFRESH_DELAY_MS)
    })
    return () => {
      stop()
      clearTimeout(timer)
    }
  }, [active, client, documentId, queryClient])

  return {
    versions: query.data ?? null,
    loading: query.isFetching,
    error: asHistoryError(query.error),
    refresh: () => void query.refetch(),
  }
}
