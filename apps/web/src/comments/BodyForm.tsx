import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'

import { describeError, fieldErrors } from '../api/describe.ts'
import { MAX_BODY_CHARS } from './schemas.ts'

/** Start warning when this few characters are left. */
const WARN_WHEN_LEFT = 200

interface Props {
  /** What a screen reader calls the box, and what the submit button says when idle. */
  label: string
  submitLabel: string
  initial?: string
  pending: boolean
  /** Why writing is not possible right now (offline), shown instead of letting the request fail. */
  blockedReason?: string | null
  /** The last attempt's failure, shown under the box. What was typed is kept so it can be tried again. */
  error?: unknown
  onSubmit: (body: string) => void
  onCancel: () => void
}

/**
 * A box for the text of one comment, used to write a new thread, a reply, or an edit.
 *
 * The text is plain: the server stores exactly what is sent (after tidying line breaks and stripping
 * invisible control characters), and it is shown back as text, never as markup.
 */
export function BodyForm({ label, submitLabel, initial = '', pending, blockedReason = null, error, onSubmit, onCancel }: Props) {
  const [body, setBody] = useState(initial)
  const box = useRef<HTMLTextAreaElement>(null)

  // The person just asked to write here: put the cursor in the box (at the end, for an edit).
  useEffect(() => {
    const element = box.current
    if (element === null) return
    element.focus()
    element.setSelectionRange(element.value.length, element.value.length)
  }, [])

  const left = MAX_BODY_CHARS - body.length
  const canSend = !pending && blockedReason === null && body.trim() !== ''

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (canSend) onSubmit(body)
  }
  // Ctrl/Cmd+Enter sends; Escape backs out. Plain Enter is a line break, like in any comment box.
  const keys = (event: KeyboardEvent) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && canSend) {
      event.preventDefault()
      onSubmit(body)
    } else if (event.key === 'Escape' && !pending) {
      event.preventDefault()
      onCancel()
    }
  }

  const problems = fieldErrors(error, 'body')

  return (
    <form className="body-form" onSubmit={submit}>
      <textarea
        ref={box}
        aria-label={label}
        value={body}
        rows={3}
        maxLength={MAX_BODY_CHARS}
        disabled={pending}
        onChange={(event) => setBody(event.target.value)}
        onKeyDown={keys}
      />
      {left <= WARN_WHEN_LEFT && (
        <p className="hint" role="status">
          {left} character{left === 1 ? '' : 's'} left
        </p>
      )}
      {blockedReason !== null && <p className="hint">{blockedReason}</p>}
      {error !== undefined && error !== null && (
        <p className="form-error" role="alert">
          {problems.length > 0 ? problems.join(' ') : describeError(error)}
        </p>
      )}
      <div className="body-form-actions">
        <button type="submit" className="button button-primary" disabled={!canSend}>
          {pending ? 'Sending…' : submitLabel}
        </button>
        <button type="button" className="button" disabled={pending} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  )
}
