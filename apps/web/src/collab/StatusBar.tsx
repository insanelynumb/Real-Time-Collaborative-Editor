import type { LocalCopyState } from '../offline/persistence.ts'
import type { ConnectionStatus } from './useCollabDocument.ts'

export interface ConnectionDescription {
  tone: 'ok' | 'busy' | 'warn'
  text: string
}

/**
 * What to tell the user about the connection. The wording is deliberate and must stay TRUE: edits
 * made while disconnected are safe past a closed tab only when a copy is really being saved on this
 * device (`localCopy === 'active'`). Otherwise they live only in this tab, and we say so instead of
 * implying they are safe.
 *
 * `ready` is "the editor is showing": either the first sync finished, or a saved copy opened it
 * before the connection was up. It defaults to `synced`.
 */
export function describeConnection(input: {
  status: ConnectionStatus
  synced: boolean
  hasUnsyncedChanges: boolean
  ready?: boolean
  localCopy?: LocalCopyState | 'off'
}): ConnectionDescription {
  const ready = input.ready ?? input.synced
  if (!ready) {
    return input.status === 'disconnected'
      ? { tone: 'warn', text: 'Cannot reach the server. Retrying…' }
      : { tone: 'busy', text: 'Connecting…' }
  }
  if (input.status !== 'connected') {
    // Opened from the copy on this device, and the first connection attempt is still under way.
    if (input.status === 'connecting' && !input.synced) return { tone: 'busy', text: 'Connecting…' }
    return input.localCopy === 'active'
      ? {
          tone: 'warn',
          text: 'Offline. Your changes are saved on this device and will sync when the connection returns.',
        }
      : {
          tone: 'warn',
          text: 'Offline. Your changes are held in this tab and will sync when the connection returns. Keep this tab open.',
        }
  }
  return input.hasUnsyncedChanges ? { tone: 'busy', text: 'Syncing…' } : { tone: 'ok', text: 'All changes synced' }
}

export function StatusBar(props: {
  status: ConnectionStatus
  synced: boolean
  hasUnsyncedChanges: boolean
  ready?: boolean
  localCopy?: LocalCopyState | 'off'
}) {
  const { tone, text } = describeConnection(props)
  return (
    <p className={`status status-${tone}`} role="status" aria-live="polite">
      {text}
    </p>
  )
}
