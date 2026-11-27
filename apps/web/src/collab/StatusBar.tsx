import type { ConnectionStatus } from './useCollabDocument.ts'

export interface ConnectionDescription {
  tone: 'ok' | 'busy' | 'warn'
  text: string
}

/**
 * What to tell the user about the connection. The wording is deliberate: until offline
 * persistence exists (Phase 3), edits made while disconnected live only in this browser tab,
 * so we say so instead of implying they are safe.
 */
export function describeConnection(input: {
  status: ConnectionStatus
  synced: boolean
  hasUnsyncedChanges: boolean
}): ConnectionDescription {
  if (!input.synced) {
    return input.status === 'disconnected'
      ? { tone: 'warn', text: 'Cannot reach the server. Retrying…' }
      : { tone: 'busy', text: 'Connecting…' }
  }
  if (input.status !== 'connected') {
    return {
      tone: 'warn',
      text: 'Offline. Your changes are held in this tab and will sync when the connection returns. Keep this tab open.',
    }
  }
  return input.hasUnsyncedChanges ? { tone: 'busy', text: 'Syncing…' } : { tone: 'ok', text: 'All changes synced' }
}

export function StatusBar(props: { status: ConnectionStatus; synced: boolean; hasUnsyncedChanges: boolean }) {
  const { tone, text } = describeConnection(props)
  return (
    <p className={`status status-${tone}`} role="status" aria-live="polite">
      {text}
    </p>
  )
}
