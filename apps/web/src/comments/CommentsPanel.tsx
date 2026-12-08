import { useState } from 'react'

import { describeError } from '../api/describe.ts'
import { BodyForm } from './BodyForm.tsx'
import type { Draft, ThreadStatuses } from './highlights.ts'
import { useCreateThread } from './hooks.ts'
import type { Thread } from './schemas.ts'
import { ThreadCard } from './ThreadCard.tsx'
import type { StartNotice } from './useComments.ts'

const NOTICES: Record<StartNotice, string> = {
  'nothing-selected': 'Select some words in the document first.',
  'not-ready': 'The document is still loading. Try again in a moment.',
}

type Tab = 'open' | 'resolved'

interface Props {
  documentId: string
  /** `undefined` while the first list is on its way. */
  threads: Thread[] | undefined
  error: unknown
  onRetry: () => void
  connected: boolean
  statuses: ThreadStatuses
  located: boolean
  activeId: string | null
  isOwner: boolean
  draft: Draft | null
  hasSelection: boolean
  notice: StartNotice | null
  onStartDraft: () => void
  onCancelDraft: () => void
  onCreated: (thread: Thread) => void
  onFocusThread: (threadId: string) => void
  onClose: () => void
}

/** The side panel: start a comment on the selected words, and read and answer the discussions on the document. */
export function CommentsPanel(props: Props) {
  const { threads, error, onRetry, connected, statuses, located, activeId, isOwner, draft, documentId } = props
  const [tab, setTab] = useState<Tab>('open')

  // Someone clicked a highlight (or a card) for a thread on the other tab: follow it, so it is visible.
  const [seen, setSeen] = useState(activeId)
  if (seen !== activeId) {
    setSeen(activeId)
    const target = threads?.find((thread) => thread.id === activeId)
    if (target !== undefined) setTab(target.resolved ? 'resolved' : 'open')
  }

  const open = threads?.filter((thread) => !thread.resolved) ?? []
  const resolved = threads?.filter((thread) => thread.resolved) ?? []
  const shown = tab === 'open' ? open : resolved

  return (
    <aside className="comments-panel" aria-label="Comments">
      <div className="panel-head">
        <h2>Comments</h2>
        <button type="button" className="button" onClick={props.onClose}>
          Close
        </button>
      </div>

      {!connected && (
        <p className="banner banner-info" role="status">
          Comments need a connection. What has loaded stays readable; writing is paused until you are back online.
        </p>
      )}

      {draft !== null ? (
        <NewThread
          documentId={documentId}
          draft={draft}
          connected={connected}
          onCancel={props.onCancelDraft}
          onCreated={props.onCreated}
        />
      ) : (
        <div className="comment-start">
          <button
            type="button"
            className="button button-primary"
            disabled={!props.hasSelection || !connected}
            onClick={props.onStartDraft}
          >
            Comment on selection
          </button>
          <p className="hint">
            {props.hasSelection ? 'Comment on the words you selected.' : 'Select some words in the document to start a comment.'}
          </p>
          {props.notice !== null && (
            <p className="form-error" role="alert">
              {NOTICES[props.notice]}
            </p>
          )}
        </div>
      )}

      {threads === undefined && error === null && (
        <p className="loading" role="status">
          Loading comments…
        </p>
      )}
      {error !== null && error !== undefined && (
        <p className="form-error" role="alert">
          {describeError(error)}{' '}
          <button type="button" className="button" onClick={onRetry}>
            Try again
          </button>
        </p>
      )}

      {threads !== undefined && (
        <>
          <div className="comment-tabs" role="group" aria-label="Show">
            <button type="button" className="button" aria-pressed={tab === 'open'} onClick={() => setTab('open')}>
              Open ({open.length})
            </button>
            <button type="button" className="button" aria-pressed={tab === 'resolved'} onClick={() => setTab('resolved')}>
              Resolved ({resolved.length})
            </button>
          </div>

          {shown.length === 0 ? (
            <p className="empty">
              {tab === 'open' ? 'No open comments. Select some words and add one.' : 'Nothing has been resolved yet.'}
            </p>
          ) : (
            <ul className="thread-list">
              {shown.map((thread) => (
                <li key={thread.id}>
                  <ThreadCard
                    documentId={documentId}
                    thread={thread}
                    status={statuses[thread.id]}
                    located={located}
                    active={thread.id === activeId}
                    connected={connected}
                    isOwner={isOwner}
                    onFocus={() => props.onFocusThread(thread.id)}
                  />
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </aside>
  )
}

/** The first comment of a new thread, written while the words it is about stay marked in the document. */
function NewThread({
  documentId,
  draft,
  connected,
  onCancel,
  onCreated,
}: {
  documentId: string
  draft: Draft
  connected: boolean
  onCancel: () => void
  onCreated: (thread: Thread) => void
}) {
  const create = useCreateThread(documentId, onCreated)
  return (
    <div className="new-thread">
      <p className="thread-quote-static">
        Commenting on “{draft.quote}”
      </p>
      <BodyForm
        label="Comment"
        submitLabel="Comment"
        pending={create.isPending}
        blockedReason={connected ? null : 'You are offline. Comments need a connection.'}
        error={create.error}
        onSubmit={(body) => create.mutate({ anchor: draft.anchor, quote: draft.quote, body })}
        onCancel={() => {
          create.reset()
          onCancel()
        }}
      />
    </div>
  )
}
