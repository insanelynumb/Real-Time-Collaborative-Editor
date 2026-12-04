import { useState, type FormEvent } from 'react'

import type { HistoryClient } from './client.ts'
import { HistoryError } from './client.ts'
import { versionMeta, versionTitle } from './format.ts'
import type { Version } from './protocol.ts'
import type { VersionHistory } from './useVersionHistory.ts'

const MAX_LABEL = 100

interface Props {
  history: VersionHistory
  client: HistoryClient | null
  connected: boolean
  /** This tab has edits the server has not received. A version saved now would not contain them. */
  hasUnsyncedChanges: boolean
  /** Only owners may delete a version. (The server enforces it; this only decides whether to offer it.) */
  canDelete: boolean
  openVersionId: string | null
  onOpenVersion: (version: Version) => void
  onDeleted: (versionId: string) => void
  onClose: () => void
}

function messageFor(error: unknown): string {
  return error instanceof HistoryError ? error.message : 'Something went wrong with version history. Try again.'
}

/** The list of past versions of the document, with "save a version" at the top. */
export function HistoryPanel({
  history,
  client,
  connected,
  hasUnsyncedChanges,
  canDelete,
  openVersionId,
  onOpenVersion,
  onDeleted,
  onClose,
}: Props) {
  const [label, setLabel] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saved, setSaved] = useState<string | null>(null)
  const [confirming, setConfirming] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)

  const canSave = connected && !hasUnsyncedChanges && client !== null && !saving && label.trim() !== ''

  const save = async (event: FormEvent) => {
    event.preventDefault()
    if (!canSave || client === null) return
    setSaving(true)
    setSaveError(null)
    setSaved(null)
    try {
      const version = await client.create(label)
      setLabel('')
      setSaved(`Saved “${versionTitle(version)}”.`)
      history.refresh()
    } catch (error) {
      setSaveError(messageFor(error))
    } finally {
      setSaving(false)
    }
  }

  const remove = async (version: Version) => {
    if (client === null) return
    setDeleting(true)
    setDeleteError(null)
    try {
      await client.remove(version.id)
      setConfirming(null)
      onDeleted(version.id)
      history.refresh()
    } catch (error) {
      setDeleteError(messageFor(error))
    } finally {
      setDeleting(false)
    }
  }

  let saveHint: string | null = null
  if (!connected) saveHint = 'Saving a version needs a connection.'
  else if (hasUnsyncedChanges) saveHint = 'Waiting for your latest changes to sync…'

  return (
    <aside className="history-panel" aria-label="Version history">
      <div className="history-head">
        <h2>Version history</h2>
        <button type="button" className="button" onClick={onClose}>
          Close
        </button>
      </div>

      <form className="history-save" onSubmit={(event) => void save(event)}>
        <label htmlFor="version-label">Name this version</label>
        <div className="history-save-row">
          <input
            id="version-label"
            value={label}
            maxLength={MAX_LABEL}
            placeholder="For example: Sent to the client"
            onChange={(event) => setLabel(event.target.value)}
            disabled={!connected}
          />
          <button type="submit" className="button" disabled={!canSave}>
            {saving ? 'Saving…' : 'Save version'}
          </button>
        </div>
        {saveHint !== null && <p className="hint">{saveHint}</p>}
        {saveError !== null && (
          <p className="form-error" role="alert">
            {saveError}
          </p>
        )}
        {saved !== null && (
          <p className="hint" role="status">
            {saved}
          </p>
        )}
      </form>

      {!connected && (
        <p className="banner banner-info" role="status">
          History needs a connection. It will load when you are back online.
        </p>
      )}

      {connected && history.error !== null && (
        <p className="form-error" role="alert">
          {history.error.message}{' '}
          <button type="button" className="button" onClick={history.refresh}>
            Try again
          </button>
        </p>
      )}

      {connected && history.versions === null && history.error === null && (
        <p className="loading" role="status">
          Loading versions…
        </p>
      )}

      {history.versions !== null && history.versions.length === 0 && (
        <p className="empty">
          No versions yet. Name one above, or keep editing: the document’s earlier states are kept automatically.
        </p>
      )}

      {deleteError !== null && (
        <p className="form-error" role="alert">
          {deleteError}
        </p>
      )}

      {history.versions !== null && history.versions.length > 0 && (
        <ul className="version-list">
          {history.versions.map((version) => (
            <li key={version.id} className="version-row">
              <button
                type="button"
                className="version-open"
                aria-current={openVersionId === version.id ? 'true' : undefined}
                onClick={() => onOpenVersion(version)}
              >
                <span className="version-title">{versionTitle(version)}</span>
                <span className="version-meta">{versionMeta(version)}</span>
              </button>
              {canDelete && confirming !== version.id && (
                <button
                  type="button"
                  className="button"
                  aria-label={`Delete ${versionTitle(version)}`}
                  onClick={() => {
                    setDeleteError(null)
                    setConfirming(version.id)
                  }}
                >
                  Delete
                </button>
              )}
              {canDelete && confirming === version.id && (
                <span className="version-confirm" role="group" aria-label={`Delete ${versionTitle(version)}?`}>
                  <button type="button" className="button button-danger" disabled={deleting} onClick={() => void remove(version)}>
                    {deleting ? 'Deleting…' : 'Delete for good'}
                  </button>
                  <button type="button" className="button" disabled={deleting} onClick={() => setConfirming(null)}>
                    Keep
                  </button>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </aside>
  )
}
