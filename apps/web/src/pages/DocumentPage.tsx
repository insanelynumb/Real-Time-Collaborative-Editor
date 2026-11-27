import { isDocumentId } from '@collab/editor-schema'
import { useEffect, useRef, useState } from 'react'
import { Link, useParams } from 'react-router'

import { CollabEditor } from '../collab/CollabEditor.tsx'
import { StatusBar } from '../collab/StatusBar.tsx'
import { useCollabDocument } from '../collab/useCollabDocument.ts'
import { InvalidLinkPage } from './ErrorPages.tsx'

export function DocumentPage() {
  const { documentId } = useParams()
  if (documentId === undefined || !isDocumentId(documentId)) return <InvalidLinkPage />

  // The key resets everything (connection, editor) when navigating between documents.
  return <DocumentView key={documentId} documentId={documentId} />
}

function DocumentView({ documentId }: { documentId: string }) {
  const collab = useCollabDocument(documentId)

  return (
    <>
      <header className="app-header">
        <Link to="/" className="brand">
          Collaborative Editor
        </Link>
        <div className="header-actions">
          <CopyLinkButton />
          <Link to="/" className="button">
            New document
          </Link>
        </div>
      </header>

      <main className="page">
        {collab.rejectedReason !== null ? (
          <section className="message" role="alert">
            <h1>This document can’t be opened</h1>
            <p>The server refused the connection (reason: {collab.rejectedReason}).</p>
          </section>
        ) : collab.ydoc !== null && collab.provider !== null && collab.synced ? (
          <CollabEditor ydoc={collab.ydoc} provider={collab.provider} />
        ) : (
          <p className="loading">Loading document…</p>
        )}

        {collab.rejectedReason === null && (
          <StatusBar
            status={collab.status}
            synced={collab.synced}
            hasUnsyncedChanges={collab.hasUnsyncedChanges}
          />
        )}
      </main>
    </>
  )
}

function CopyLinkButton() {
  const [feedback, setFeedback] = useState<string | null>(null)
  const timer = useRef<number | undefined>(undefined)

  useEffect(() => () => window.clearTimeout(timer.current), [])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href)
      setFeedback('Link copied')
    } catch {
      // The clipboard API needs a secure context and permission; never fail silently.
      setFeedback('Could not copy. Copy the address from the browser bar instead.')
    }
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setFeedback(null), 3000)
  }

  return (
    <>
      <button type="button" className="button" onClick={() => void copy()}>
        Copy link
      </button>
      <span className="copy-feedback" role="status" aria-live="polite">
        {feedback}
      </span>
    </>
  )
}
