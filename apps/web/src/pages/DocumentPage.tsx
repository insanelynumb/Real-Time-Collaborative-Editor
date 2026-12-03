import { isDocumentId } from '@collab/editor-schema'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Link, useLocation, useParams } from 'react-router'

import { describeError } from '../api/describe.ts'
import { queryKeys, useDocument, useUpdateDocument } from '../api/hooks.ts'
import { canEditContent, type DocumentSummary } from '../api/schemas.ts'
import { loginUrl } from '../auth/redirect.ts'
import { AppHeader } from '../components/AppHeader.tsx'
import { CollabEditor } from '../collab/CollabEditor.tsx'
import { StatusBar } from '../collab/StatusBar.tsx'
import { useCollabDocument, type AccessProblem } from '../collab/useCollabDocument.ts'
import { ShareDialog } from '../share/ShareDialog.tsx'
import { DocumentProblemPage, InvalidLinkPage, problemFromError } from './ErrorPages.tsx'

export function DocumentPage() {
  const { documentId } = useParams()
  if (documentId === undefined || !isDocumentId(documentId)) return <InvalidLinkPage />

  // The key resets everything (access check, connection, editor) when navigating between documents.
  return <DocumentGate key={documentId} documentId={documentId} />
}

/**
 * Step 1: ask the API whether this person may open the document at all. Only then is a
 * connection (and a ticket) requested, so someone with no access never touches the sync service.
 */
function DocumentGate({ documentId }: { documentId: string }) {
  const document = useDocument(documentId)
  const location = useLocation()
  const returnTo = `${location.pathname}${location.search}`

  if (document.isPending) {
    return (
      <>
        <AppHeader />
        <p className="loading page">Opening document…</p>
      </>
    )
  }
  if (document.isError) {
    return (
      <>
        <AppHeader />
        <DocumentProblemPage
          problem={problemFromError(document.error)}
          returnTo={returnTo}
          onRetry={() => void document.refetch()}
        />
      </>
    )
  }
  return <OpenDocument document={document.data} />
}

/** Step 2: connect, and show the editor as soon as the first sync is done. */
function OpenDocument({ document }: { document: DocumentSummary }) {
  const collab = useCollabDocument(document.id)
  const queryClient = useQueryClient()
  const location = useLocation()
  const [sharing, setSharing] = useState(false)

  // What the SERVER granted this connection wins over the role the page was first shown: an owner
  // can change a role while the document is open, and the connection comes back with the new one.
  const readOnly = collab.readOnly ?? !canEditContent(document.role)

  // When the granted access changes mid-session, refresh the REST copy (role badge, share button).
  const previouslyReadOnly = useRef<boolean | null>(null)
  useEffect(() => {
    if (collab.readOnly !== null && previouslyReadOnly.current !== null && previouslyReadOnly.current !== collab.readOnly) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.document(document.id) })
    }
    previouslyReadOnly.current = collab.readOnly
  }, [collab.readOnly, document.id, queryClient])

  const returnTo = `${location.pathname}${location.search}`

  // Access was taken away (or was only ever given by a link that has since been switched off).
  // Someone who can only READ has no unsent work to protect, so nothing about the document may
  // stay on screen. (An EDITOR whose session merely expired keeps their text and gets a banner
  // instead: see ConnectionProblemBanner.)
  const lostAccess = collab.problem === 'no-access' || (collab.problem === 'login-required' && readOnly)
  const showStatus = !lostAccess && !(collab.rejectedReason !== null && collab.problem === null)

  let body: ReactNode
  if (lostAccess && collab.problem !== null) {
    body = <DocumentProblemPage problem={collab.problem} returnTo={returnTo} />
  } else if (!collab.synced && collab.problem !== null) {
    body = <DocumentProblemPage problem={collab.problem} returnTo={returnTo} onRetry={collab.retry} />
  } else if (collab.rejectedReason !== null && collab.problem === null) {
    body = (
      <section className="message" role="alert">
        <h1>This document can’t be opened</h1>
        <p>The server refused the connection (reason: {collab.rejectedReason}).</p>
      </section>
    )
  } else if (collab.ydoc !== null && collab.synced) {
    body = (
      <>
        {collab.problem !== null && <ConnectionProblemBanner problem={collab.problem} returnTo={returnTo} onRetry={collab.retry} />}
        <CollabEditor ydoc={collab.ydoc} readOnly={readOnly} />
      </>
    )
  } else {
    body = <p className="loading">Loading document…</p>
  }

  return (
    <>
      <AppHeader>
        <CopyLinkButton />
        {document.role === 'owner' && (
          <button type="button" className="button" onClick={() => setSharing(true)}>
            Share
          </button>
        )}
      </AppHeader>

      <main className="page">
        {/* Once access is gone, nothing about the document stays on screen, its title included. */}
        {!lostAccess && <TitleField key={document.title} document={document} canRename={!readOnly} />}
        {body}
        {showStatus && (
          <StatusBar status={collab.status} synced={collab.synced} hasUnsyncedChanges={collab.hasUnsyncedChanges} />
        )}
      </main>

      {sharing && <ShareDialog document={document} onClose={() => setSharing(false)} />}
    </>
  )
}

/** Shown above the editor when the connection lost its access check but the person still has the text. */
function ConnectionProblemBanner({
  problem,
  returnTo,
  onRetry,
}: {
  problem: AccessProblem
  returnTo: string
  onRetry: () => void
}) {
  return (
    <p className="banner banner-warn" role="alert">
      {problem === 'login-required' ? (
        <>
          You were signed out, so your changes are not syncing. Your text is safe in this tab.{' '}
          <Link to={loginUrl(returnTo)} target="_blank" rel="noopener">
            Sign in again (opens in a new tab)
          </Link>
          , then{' '}
        </>
      ) : (
        <>We could not confirm your access, so your changes are not syncing yet. Your text is safe in this tab. </>
      )}
      <button type="button" className="button" onClick={onRetry}>
        Try again
      </button>
    </p>
  )
}

function TitleField({ document, canRename }: { document: DocumentSummary; canRename: boolean }) {
  const update = useUpdateDocument(document.id)
  const [title, setTitle] = useState(document.title)

  if (!canRename) return <h1 className="doc-heading">{document.title}</h1>

  const save = () => {
    const next = title.trim()
    if (next === '' || next === document.title) {
      setTitle(document.title)
      return
    }
    update.mutate({ title: next })
  }

  return (
    <div className="title-field">
      <input
        className="doc-heading"
        aria-label="Document title"
        value={title}
        maxLength={200}
        onChange={(event) => setTitle(event.target.value)}
        onBlur={save}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur()
        }}
      />
      {update.isError && (
        <p className="form-error" role="alert">
          {describeError(update.error)}
        </p>
      )}
    </div>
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
