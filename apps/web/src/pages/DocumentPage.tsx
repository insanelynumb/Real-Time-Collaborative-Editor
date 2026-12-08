import { isDocumentId } from '@collab/editor-schema'
import type { Editor } from '@tiptap/core'
import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Link, useLocation, useParams } from 'react-router'

import { ApiError } from '../api/client.ts'
import { describeError } from '../api/describe.ts'
import { queryKeys, rememberDocument, useDocument, useMe, useUpdateDocument, type OpenedDocument } from '../api/hooks.ts'
import { canEditContent, type DocumentSummary } from '../api/schemas.ts'
import { loginUrl } from '../auth/redirect.ts'
import { AppHeader } from '../components/AppHeader.tsx'
import { CollabEditor } from '../collab/CollabEditor.tsx'
import { PresenceBar } from '../collab/PresenceBar.tsx'
import { usePresence } from '../collab/presence.ts'
import { StatusBar } from '../collab/StatusBar.tsx'
import { useCollabDocument, type AccessProblem } from '../collab/useCollabDocument.ts'
import { canUseComments } from '../comments/access.ts'
import { CommentsPanel } from '../comments/CommentsPanel.tsx'
import { SelectionBubble } from '../comments/SelectionBubble.tsx'
import { useComments } from '../comments/useComments.ts'
import { ExportMenu } from '../export/ExportMenu.tsx'
import { formatWhen } from '../history/format.ts'
import { HistoryPanel } from '../history/HistoryPanel.tsx'
import type { Version } from '../history/protocol.ts'
import { useHistoryClient, useRestoreNotice, useVersionHistory, type RestoredNotice } from '../history/useVersionHistory.ts'
import { VersionPreview } from '../history/VersionPreview.tsx'
import { forgetDocument } from '../offline/localStore.ts'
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
 *
 * If the API cannot be REACHED, a signed-in person's saved copy of the title and role stands in
 * (`fromCache`), so a document they opened before still opens. A definite answer (not signed in, no
 * access, not found) is never replaced by the saved copy.
 */
function DocumentGate({ documentId }: { documentId: string }) {
  const document = useDocument(documentId)
  const userId = useMe().data?.id ?? null
  const location = useLocation()
  const returnTo = `${location.pathname}${location.search}`

  const refetch = document.refetch
  const fromCache = document.data?.fromCache === true
  // Back online: replace the saved title and role with the server's current answer (which may now say "no access").
  useEffect(() => {
    if (!fromCache) return
    const back = () => void refetch()
    window.addEventListener('online', back)
    return () => window.removeEventListener('online', back)
  }, [fromCache, refetch])

  // The server says this person may not have the document (or it is gone): the copy on this device must not outlive that.
  const refusedStatus = document.error instanceof ApiError ? document.error.status : null
  useEffect(() => {
    if (userId !== null && (refusedStatus === 403 || refusedStatus === 404)) void forgetDocument(userId, documentId)
  }, [userId, refusedStatus, documentId])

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

/** Step 2: connect, and show the editor as soon as the first sync is done (or a copy saved on this device has opened it). */
function OpenDocument({ document }: { document: OpenedDocument }) {
  const me = useMe()
  const userId = me.data?.id ?? null
  const collab = useCollabDocument(document.id, userId)
  const presence = usePresence(collab.provider)
  const queryClient = useQueryClient()
  const location = useLocation()
  const [sharing, setSharing] = useState(false)

  // Remember the title and role the server just gave, so this document can open next time with no connection.
  useEffect(() => {
    if (userId !== null) rememberDocument(userId, document)
  }, [userId, document])

  // This page was opened from the saved copy. Once the connection is up, ask the server how things stand now.
  const refreshFromServer = document.fromCache === true && collab.synced
  useEffect(() => {
    if (refreshFromServer) void queryClient.invalidateQueries({ queryKey: queryKeys.document(document.id) })
  }, [refreshFromServer, document.id, queryClient])

  // The server has refused this person's ticket for good: the copy on this device must not outlive their access.
  // (An expired SESSION is not that: it keeps the copy, so edits made meanwhile are not lost.)
  useEffect(() => {
    if (userId !== null && collab.problem === 'no-access') void forgetDocument(userId, document.id)
  }, [userId, collab.problem, document.id])

  // What the SERVER granted this connection wins over the role the page was first shown: an owner
  // can change a role while the document is open, and the connection comes back with the new one.
  const readOnly = collab.readOnly ?? !canEditContent(document.role)

  // --- Version history, comments and export ---------------------------------------------------
  // The export reads the editor only at the moment a format is chosen, so a ref is enough for that.
  // The comments need to RE-RENDER when the editor appears or is replaced (a new connection builds a
  // new one), so the same callback also keeps it in state.
  const liveEditor = useRef<Editor | null>(null)
  const [editorInstance, setEditorInstance] = useState<Editor | null>(null)
  const setLiveEditor = useCallback((editor: Editor | null) => {
    liveEditor.current = editor
    setEditorInstance(editor)
  }, [])
  const getLiveContent = useCallback(() => liveEditor.current?.getJSON() ?? null, [])

  const connected = collab.status === 'connected' && collab.synced
  const historyClient = useHistoryClient(collab.provider, connected)
  const restored = useRestoreNotice(historyClient)
  // One side panel at a time: history or comments.
  const [sidePanel, setSidePanel] = useState<'history' | 'comments' | null>(null)
  const [previewing, setPreviewing] = useState<Version | null>(null)
  // History is for people who can edit. If the server changes this person's access to read-only while
  // the panel is open, it simply stops showing: nothing needs to be "closed" by an effect.
  const canUseHistory = !readOnly && collab.ready && collab.provider !== null
  const panelOpen = sidePanel === 'history' && canUseHistory
  const preview = canUseHistory ? previewing : null
  const history = useVersionHistory(document.id, historyClient, connected, panelOpen)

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

  // Comments: for signed-in people who may comment. The role the latest TICKET carried wins over the one the
  // page was first shown, because a commenter demoted to viewer is read-only before and after, and only the
  // role says the discussion must disappear.
  const role = collab.role ?? document.role
  const mayComment = canUseComments(role, userId !== null)
  // Access to the discussion was taken away: close its panel, so it does not spring back open if access returns.
  // (This asks about the PERSON's access only, not whether the editor is ready, so a reconnect does not close it.)
  if (sidePanel === 'comments' && !mayComment) setSidePanel(null)
  const commentsAvailable = mayComment && !lostAccess && collab.ready && collab.provider !== null
  const commentsOpen = sidePanel === 'comments' && commentsAvailable
  const showComments = useCallback(() => {
    setSidePanel('comments')
    setPreviewing(null)
  }, [])
  const comments = useComments({
    documentId: document.id,
    editor: editorInstance,
    provider: collab.provider,
    connected,
    enabled: commentsAvailable,
    onReveal: showComments,
  })

  let body: ReactNode
  if (lostAccess && collab.problem !== null) {
    body = <DocumentProblemPage problem={collab.problem} returnTo={returnTo} />
  } else if (!collab.ready && collab.problem !== null) {
    body = <DocumentProblemPage problem={collab.problem} returnTo={returnTo} onRetry={collab.retry} />
  } else if (collab.rejectedReason !== null && collab.problem === null) {
    body = (
      <section className="message" role="alert">
        <h1>This document can’t be opened</h1>
        <p>The server refused the connection (reason: {collab.rejectedReason}).</p>
      </section>
    )
  } else if (collab.ydoc !== null && collab.ready) {
    body = (
      <>
        {document.fromCache === true && (
          <p className="banner banner-info" role="status">
            The server could not be reached, so this is the copy saved on this device. Your access is checked when the
            connection returns.
          </p>
        )}
        {readOnly && collab.synced && collab.localCopy === 'active' && collab.hasUnsyncedChanges && userId !== null && (
          <DiscardLocalChangesBanner userId={userId} documentId={document.id} />
        )}
        {collab.problem !== null && (
          <ConnectionProblemBanner
            problem={collab.problem}
            returnTo={returnTo}
            onRetry={collab.retry}
            savedOnDevice={collab.localCopy === 'active'}
          />
        )}
        <div className={panelOpen || commentsOpen ? 'workspace workspace-with-panel' : 'workspace'}>
          <div className="workspace-main">
            {restored.notice !== null && <RestoredBanner notice={restored.notice} onDismiss={restored.dismiss} />}
            {/* Hidden, not unmounted, while a past version is shown: nothing is torn down, and the
                person's place in the document is where they left it. */}
            <div hidden={preview !== null}>
              <CollabEditor
                ydoc={collab.ydoc}
                provider={collab.provider}
                userName={me.data?.display_name ?? 'Anonymous'}
                readOnly={readOnly}
                onEditor={setLiveEditor}
                commentCallbacks={comments.editorCallbacks}
              >
                <SelectionBubble
                  editor={editorInstance}
                  enabled={commentsAvailable && comments.draft === null && preview === null}
                  onComment={() => {
                    if (comments.startDraft()) showComments()
                  }}
                />
              </CollabEditor>
            </div>
            {preview !== null && historyClient !== null && (
              <VersionPreview
                documentId={document.id}
                client={historyClient}
                version={preview}
                documentTitle={document.title}
                connected={connected}
                canRestore={canUseHistory}
                onBack={() => setPreviewing(null)}
                onRestored={() => {
                  setPreviewing(null)
                  history.refresh()
                }}
              />
            )}
          </div>
          {panelOpen && (
            <HistoryPanel
              history={history}
              client={historyClient}
              connected={connected}
              hasUnsyncedChanges={collab.hasUnsyncedChanges}
              canDelete={document.role === 'owner'}
              openVersionId={preview?.id ?? null}
              onOpenVersion={setPreviewing}
              onDeleted={(id) => setPreviewing((current) => (current?.id === id ? null : current))}
              onClose={() => setSidePanel(null)}
            />
          )}
          {commentsOpen && (
            <CommentsPanel
              documentId={document.id}
              threads={comments.threads}
              error={comments.error}
              onRetry={comments.reload}
              connected={connected}
              statuses={comments.statuses}
              located={comments.ready}
              activeId={comments.activeId}
              isOwner={role === 'owner'}
              draft={comments.draft}
              hasSelection={comments.hasSelection}
              notice={comments.notice}
              onStartDraft={() => void comments.startDraft()}
              onCancelDraft={comments.cancelDraft}
              onCreated={comments.finishDraft}
              onFocusThread={comments.focusThread}
              onClose={() => setSidePanel(null)}
            />
          )}
        </div>
      </>
    )
  } else {
    body = <p className="loading">Loading document…</p>
  }

  return (
    <>
      <AppHeader>
        {!lostAccess && collab.synced && <PresenceBar {...presence} />}
        {!lostAccess && collab.ready && preview === null && <ExportMenu getContent={getLiveContent} title={document.title} />}
        {canUseHistory && !lostAccess && (
          <button
            type="button"
            className="button"
            aria-expanded={panelOpen}
            onClick={() => setSidePanel((current) => (current === 'history' ? null : 'history'))}
          >
            History
          </button>
        )}
        {commentsAvailable && (
          <button
            type="button"
            className="button"
            aria-expanded={commentsOpen}
            onClick={() => {
              if (commentsOpen) setSidePanel(null)
              else showComments()
            }}
          >
            Comments{comments.openCount > 0 ? ` (${comments.openCount})` : ''}
          </button>
        )}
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
          <StatusBar
            status={collab.status}
            synced={collab.synced}
            ready={collab.ready}
            localCopy={collab.localCopy}
            hasUnsyncedChanges={collab.hasUnsyncedChanges}
          />
        )}
      </main>

      {sharing && <ShareDialog document={document} onClose={() => setSharing(false)} />}
    </>
  )
}

/**
 * Shown to EVERYONE connected (viewers included) when someone restores an earlier version: the text
 * on their screen has just changed under them, and they should know why.
 */
function RestoredBanner({ notice, onDismiss }: { notice: RestoredNotice; onDismiss: () => void }) {
  return (
    <p className="banner banner-info" role="status">
      {notice.by} restored the document to the version from {formatWhen(notice.capturedAt)}.{' '}
      <button type="button" className="button" onClick={onDismiss}>
        Dismiss
      </button>
    </p>
  )
}

/**
 * Shown to someone who is now read-only but whose device still holds edits the server would not take
 * (they were demoted while offline). Without this they would see their own changes on screen and
 * assume everyone else does too. Discarding throws those edits away and reloads the server's version.
 */
function DiscardLocalChangesBanner({ userId, documentId }: { userId: string; documentId: string }) {
  const [working, setWorking] = useState(false)
  return (
    <p className="banner banner-warn" role="alert">
      Some changes made on this device could not be saved, because you can no longer edit this document. They are
      still showing here but nobody else can see them.{' '}
      <button
        type="button"
        className="button"
        disabled={working}
        onClick={() => {
          setWorking(true)
          void forgetDocument(userId, documentId).then(() => window.location.reload())
        }}
      >
        Discard them and reload
      </button>
    </p>
  )
}

/** Shown above the editor when the connection lost its access check but the person still has the text. */
function ConnectionProblemBanner({
  problem,
  returnTo,
  onRetry,
  savedOnDevice,
}: {
  problem: AccessProblem
  returnTo: string
  onRetry: () => void
  /** Is a copy really being saved on this device? Only then may the banner say the text is safe there. */
  savedOnDevice: boolean
}) {
  const safe = savedOnDevice ? 'Your changes are saved on this device' : 'Your text is safe in this tab'
  return (
    <p className="banner banner-warn" role="alert">
      {problem === 'login-required' ? (
        <>
          You were signed out, so your changes are not syncing. {safe}.{' '}
          <Link to={loginUrl(returnTo)} target="_blank" rel="noopener">
            Sign in again (opens in a new tab)
          </Link>
          , then{' '}
        </>
      ) : (
        <>We could not confirm your access, so your changes are not syncing yet. {safe}. </>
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
