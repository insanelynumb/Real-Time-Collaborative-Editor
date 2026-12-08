import { useEffect, useRef, useState } from 'react'

import { describeError } from '../api/describe.ts'
import { formatWhen } from '../history/format.ts'
import { BodyForm } from './BodyForm.tsx'
import type { ThreadStatus } from './highlights.ts'
import { useDeleteComment, useDeleteThread, useEditComment, useReply, useResolve } from './hooks.ts'
import type { Comment, Thread } from './schemas.ts'

const OFFLINE = 'You are offline. Comments need a connection.'

interface Props {
  documentId: string
  thread: Thread
  /** How the thread's words were found in the text. `undefined` when the thread is not highlighted. */
  status: ThreadStatus | undefined
  /** False until the editor can find anything at all: a "lost" before that means "not known yet". */
  located: boolean
  active: boolean
  connected: boolean
  /** The owner may delete anybody's comment. (The server enforces it; this decides whether to offer it.) */
  isOwner: boolean
  onFocus: () => void
}

/** One discussion: the words it is about, its comments in order, and what can be done with it. */
export function ThreadCard({ documentId, thread, status, located, active, connected, isOwner, onFocus }: Props) {
  const resolve = useResolve(documentId, thread.id)
  const reply = useReply(documentId, thread.id)
  const remove = useDeleteThread(documentId, thread.id)
  const [replying, setReplying] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const card = useRef<HTMLElement>(null)

  // Clicking a highlight in the text makes its card the active one: bring it into view in the panel.
  useEffect(() => {
    const element = card.current
    if (active && element !== null && typeof element.scrollIntoView === 'function') element.scrollIntoView({ block: 'nearest' })
  }, [active])

  const blockedReason = connected ? null : OFFLINE
  const canDeleteThread = thread.mine || isOwner

  return (
    <article ref={card} className={active ? 'thread thread-active' : 'thread'} aria-label={`Comment thread on “${thread.quote}”`}>
      <button type="button" className="thread-quote" aria-current={active ? 'true' : undefined} title="Show in the document" onClick={onFocus}>
        “{thread.quote}”
      </button>

      {located && status === 'lost' && (
        <p className="thread-note">
          The words this is about were deleted or changed too much to find. The comment is kept, with the words as they were.
        </p>
      )}
      {located && status === 'approximate' && (
        <p className="thread-note">Found again by its words, so the highlight may be slightly off.</p>
      )}
      {thread.resolved && (
        <p className="thread-note">
          Resolved{thread.resolved_by_name === null ? '' : ` by ${thread.resolved_by_name}`}
          {thread.resolved_at === null ? '' : ` · ${formatWhen(thread.resolved_at)}`}
        </p>
      )}

      <ul className="comment-list">
        {thread.comments.map((comment) => (
          <CommentRow
            key={comment.id}
            documentId={documentId}
            thread={thread}
            comment={comment}
            connected={connected}
            canRemove={thread.comments.length > 1 && (comment.mine || isOwner)}
          />
        ))}
      </ul>

      {replying ? (
        <BodyForm
          label="Reply"
          submitLabel="Reply"
          pending={reply.isPending}
          blockedReason={blockedReason}
          error={reply.error}
          onSubmit={(body) => reply.mutate(body, { onSuccess: () => setReplying(false) })}
          onCancel={() => {
            setReplying(false)
            reply.reset()
          }}
        />
      ) : (
        <div className="thread-actions">
          <button type="button" className="button" disabled={blockedReason !== null} onClick={() => setReplying(true)}>
            Reply
          </button>
          <button
            type="button"
            className="button"
            disabled={blockedReason !== null || resolve.isPending}
            onClick={() => resolve.mutate(!thread.resolved)}
          >
            {thread.resolved ? 'Reopen' : 'Resolve'}
          </button>
          {canDeleteThread && !confirming && (
            <button type="button" className="button" disabled={blockedReason !== null} onClick={() => setConfirming(true)}>
              Delete thread
            </button>
          )}
          {canDeleteThread && confirming && (
            <span className="thread-confirm" role="group" aria-label="Delete this thread?">
              <button type="button" className="button button-danger" disabled={remove.isPending} onClick={() => remove.mutate()}>
                {remove.isPending ? 'Deleting…' : 'Delete for good'}
              </button>
              <button type="button" className="button" disabled={remove.isPending} onClick={() => setConfirming(false)}>
                Keep
              </button>
            </span>
          )}
        </div>
      )}
      {resolve.isError && (
        <p className="form-error" role="alert">
          {describeError(resolve.error)}
        </p>
      )}
      {remove.isError && (
        <p className="form-error" role="alert">
          {describeError(remove.error)}
        </p>
      )}
    </article>
  )
}

function CommentRow({
  documentId,
  thread,
  comment,
  connected,
  canRemove,
}: {
  documentId: string
  thread: Thread
  comment: Comment
  connected: boolean
  canRemove: boolean
}) {
  const edit = useEditComment(documentId, thread.id, comment.id)
  const remove = useDeleteComment(documentId, thread.id, comment.id)
  const [editing, setEditing] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const blockedReason = connected ? null : OFFLINE

  return (
    <li className="comment">
      <p className="comment-meta">
        <strong>{comment.author_name ?? 'Deleted account'}</strong> <span>{formatWhen(comment.created_at)}</span>
        {comment.edited_at !== null && <span> · edited</span>}
      </p>

      {editing ? (
        <BodyForm
          label="Edit comment"
          submitLabel="Save"
          initial={comment.body}
          pending={edit.isPending}
          blockedReason={blockedReason}
          error={edit.error}
          onSubmit={(body) => edit.mutate(body, { onSuccess: () => setEditing(false) })}
          onCancel={() => {
            setEditing(false)
            edit.reset()
          }}
        />
      ) : (
        <>
          <p className="comment-body">{comment.body}</p>
          {(comment.mine || canRemove) && (
            <div className="comment-actions">
              {comment.mine && (
                <button type="button" className="button" disabled={blockedReason !== null} onClick={() => setEditing(true)}>
                  Edit
                </button>
              )}
              {canRemove && !confirming && (
                <button type="button" className="button" disabled={blockedReason !== null} onClick={() => setConfirming(true)}>
                  Delete
                </button>
              )}
              {canRemove && confirming && (
                <span className="thread-confirm" role="group" aria-label="Delete this comment?">
                  <button type="button" className="button button-danger" disabled={remove.isPending} onClick={() => remove.mutate()}>
                    {remove.isPending ? 'Deleting…' : 'Delete for good'}
                  </button>
                  <button type="button" className="button" disabled={remove.isPending} onClick={() => setConfirming(false)}>
                    Keep
                  </button>
                </span>
              )}
            </div>
          )}
          {remove.isError && (
            <p className="form-error" role="alert">
              {describeError(remove.error)}
            </p>
          )}
        </>
      )}
    </li>
  )
}
