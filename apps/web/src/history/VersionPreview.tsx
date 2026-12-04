import { createEditorExtensions } from '@collab/editor-schema'
import type { JSONContent } from '@tiptap/core'
import { useQuery } from '@tanstack/react-query'
import { EditorContent, useEditor } from '@tiptap/react'
import { useCallback, useState } from 'react'

import { ExportMenu } from '../export/ExportMenu.tsx'
import type { HistoryClient } from './client.ts'
import { HistoryError } from './client.ts'
import { formatWhen, versionMeta, versionTitle } from './format.ts'
import type { Version } from './protocol.ts'
import { versionKeys } from './useVersionHistory.ts'

/**
 * A past version, shown read-only in place of the editor. Nothing here touches the live document: the
 * version is fetched from the server as plain content and shown in a separate editor that is bound to
 * nothing, so looking at the past cannot change the present. "Restore" is the one deliberate action.
 */
export function VersionPreview({
  documentId,
  client,
  version,
  documentTitle,
  connected,
  canRestore,
  onRestored,
  onBack,
}: {
  documentId: string
  client: HistoryClient
  version: Version
  documentTitle: string
  connected: boolean
  canRestore: boolean
  onRestored: () => void
  onBack: () => void
}) {
  // A saved version never changes, so what was fetched once is right for as long as it is kept: opening
  // it again is instant, and it still shows when the connection is down.
  const query = useQuery({
    queryKey: versionKeys.content(documentId, version.id),
    queryFn: () => client.get(version.id),
    enabled: connected,
    retry: false,
    staleTime: Infinity,
    gcTime: 60_000,
    refetchOnWindowFocus: false,
  })

  const content = query.data?.content ?? null
  const getContent = useCallback(() => content, [content])
  const heading = versionTitle(version)
  const failure = query.error instanceof HistoryError ? query.error.message : query.error ? 'Could not load this version.' : null

  return (
    <section className="version-preview" aria-label="Version preview">
      <div className="preview-bar" role="status">
        <p>
          <strong>You are looking at a past version, not the current document.</strong> “{heading}” from {formatWhen(version.capturedAt)}
          {version.author ? ` by ${version.author}` : ''}.
        </p>
        <div className="preview-actions">
          {canRestore && (
            <RestoreControl client={client} versionId={version.id} disabled={content === null || !connected} onRestored={onRestored} />
          )}
          <ExportMenu getContent={getContent} title={`${documentTitle} (${heading})`} disabled={content === null} />
          <button type="button" className="button" onClick={onBack}>
            Back to the document
          </button>
        </div>
      </div>

      {content === null && failure === null && !connected && (
        <p className="banner banner-info" role="status">
          History needs a connection. This version will load when you are back online.
        </p>
      )}
      {content === null && failure === null && connected && (
        <p className="loading" role="status">
          Loading this version…
        </p>
      )}
      {failure !== null && (
        <p className="form-error" role="alert">
          {failure}{' '}
          <button type="button" className="button" onClick={() => void query.refetch()}>
            Try again
          </button>
        </p>
      )}
      {content !== null && <PreviewDocument key={version.id} content={content} meta={versionMeta(version)} />}
    </section>
  )
}

function PreviewDocument({ content, meta }: { content: JSONContent; meta: string }) {
  const [problem, setProblem] = useState<string | null>(null)
  const editor = useEditor({
    extensions: createEditorExtensions(),
    content,
    editable: false,
    injectCSS: false, // the rules live in index.css, because the Content-Security-Policy forbids inline <style>
    enableContentCheck: true,
    onContentError: ({ error }) => setProblem(error.message),
    editorProps: {
      attributes: {
        'aria-label': `Version of the document from ${meta}`,
        'aria-readonly': 'true',
        class: 'document',
      },
    },
  })

  if (problem !== null) {
    return (
      <p className="banner banner-error" role="alert">
        This version contains content this version of the app cannot display.
      </p>
    )
  }
  return (
    <div className="editor">
      <EditorContent editor={editor} />
    </div>
  )
}

/** "Restore this version", with a second step so a stray click cannot replace everyone's text. */
function RestoreControl({
  client,
  versionId,
  disabled,
  onRestored,
}: {
  client: HistoryClient
  versionId: string
  disabled: boolean
  onRestored: () => void
}) {
  const [confirming, setConfirming] = useState(false)
  const [working, setWorking] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const restore = async () => {
    setWorking(true)
    setError(null)
    try {
      await client.restore(versionId)
      onRestored()
    } catch (caught) {
      setError(caught instanceof HistoryError ? caught.message : 'Could not restore this version.')
      setConfirming(false)
    } finally {
      setWorking(false)
    }
  }

  if (!confirming) {
    return (
      <>
        <button type="button" className="button" disabled={disabled} onClick={() => setConfirming(true)}>
          Restore this version
        </button>
        {error !== null && (
          <span className="form-error" role="alert">
            {error}
          </span>
        )}
      </>
    )
  }
  return (
    <span className="restore-confirm" role="group" aria-label="Confirm restore">
      <span>Replace everyone’s current text with this version? The current text is saved as a version first, so you can undo this.</span>
      <button type="button" className="button button-primary" disabled={working || disabled} onClick={() => void restore()}>
        {working ? 'Restoring…' : 'Yes, restore'}
      </button>
      <button type="button" className="button" disabled={working} onClick={() => setConfirming(false)}>
        Cancel
      </button>
    </span>
  )
}
