import { useEffect, useRef, useState, type FormEvent } from 'react'

import { ApiError } from '../api/client.ts'
import { describeError } from '../api/describe.ts'
import {
  useAddMember,
  useChangeMember,
  useMembers,
  useRemoveMember,
  useUpdateDocument,
} from '../api/hooks.ts'
import { LINK_ACCESS, MEMBER_ROLES, type DocumentSummary, type LinkAccess, type MemberRole } from '../api/schemas.ts'

const LINK_LABELS: Record<LinkAccess, string> = {
  none: 'Only people added below',
  view: 'Anyone with the link can view',
  edit: 'Anyone with the link can edit',
}

const ROLE_LABELS: Record<MemberRole, string> = {
  viewer: 'Can view',
  commenter: 'Can comment',
  editor: 'Can edit',
}

function describeAddError(error: unknown): string {
  if (error instanceof ApiError && error.code === 'user_not_found') {
    return 'No account uses that email address yet. Ask them to create one, then add them here.'
  }
  return describeError(error)
}

/** Who can open this document. Only the owner is shown this. */
export function ShareDialog({ document, onClose }: { document: DocumentSummary; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const members = useMembers(document.id)
  const updateDocument = useUpdateDocument(document.id)
  const addMember = useAddMember(document.id)
  const changeMember = useChangeMember(document.id)
  const removeMember = useRemoveMember(document.id)
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<MemberRole>('editor')

  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => element?.close()
  }, [])

  const submit = (event: FormEvent) => {
    event.preventDefault()
    addMember.mutate({ email, role }, { onSuccess: () => setEmail('') })
  }

  return (
    <dialog
      ref={dialog}
      className="share-dialog"
      aria-labelledby="share-title"
      onClose={onClose}
      // A click on the dimmed backdrop (the dialog element itself, not its content) closes it.
      onClick={(event) => {
        if (event.target === dialog.current) dialog.current?.close()
      }}
    >
      <div className="share-body">
        <div className="share-heading">
          <h2 id="share-title">Share “{document.title}”</h2>
          <button type="button" className="button" onClick={() => dialog.current?.close()}>
            Close
          </button>
        </div>

        <section aria-labelledby="link-access-title">
          <h3 id="link-access-title">Link access</h3>
          <select
            aria-labelledby="link-access-title"
            value={document.link_access}
            disabled={updateDocument.isPending}
            onChange={(event) => updateDocument.mutate({ link_access: event.target.value as LinkAccess })}
          >
            {LINK_ACCESS.map((value) => (
              <option key={value} value={value}>
                {LINK_LABELS[value]}
              </option>
            ))}
          </select>
          {document.link_access !== 'none' && (
            <p className="hint">Anyone who has the link can open this document, even without an account.</p>
          )}
          {updateDocument.isError && (
            <p className="form-error" role="alert">
              {describeError(updateDocument.error)}
            </p>
          )}
        </section>

        <section aria-labelledby="people-title">
          <h3 id="people-title">People</h3>

          {members.isPending && <p className="loading">Loading…</p>}
          {members.isError && <p role="alert">{describeError(members.error)}</p>}
          {members.isSuccess && members.data.length === 0 && <p className="empty">Nobody else has been added yet.</p>}

          {members.isSuccess && members.data.length > 0 && (
            <ul className="member-list">
              {members.data.map((member) => (
                <li key={member.user_id} className="member-row">
                  <div className="member-main">
                    <span>{member.display_name}</span>
                    <span className="doc-meta">{member.email}</span>
                  </div>
                  <select
                    aria-label={`Role for ${member.display_name}`}
                    value={member.role}
                    disabled={changeMember.isPending}
                    onChange={(event) =>
                      changeMember.mutate({ userId: member.user_id, role: event.target.value as MemberRole })
                    }
                  >
                    {MEMBER_ROLES.map((value) => (
                      <option key={value} value={value}>
                        {ROLE_LABELS[value]}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="button danger"
                    aria-label={`Remove ${member.display_name}`}
                    disabled={removeMember.isPending}
                    onClick={() => removeMember.mutate(member.user_id)}
                  >
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          )}
          {(changeMember.isError || removeMember.isError) && (
            <p className="form-error" role="alert">
              {describeError(changeMember.error ?? removeMember.error)}
            </p>
          )}

          <form onSubmit={submit} className="add-member" noValidate>
            <label htmlFor="member-email">Add a person by email</label>
            <div className="add-member-row">
              <input
                id="member-email"
                type="email"
                autoComplete="off"
                required
                value={email}
                onChange={(event) => setEmail(event.target.value)}
              />
              <select aria-label="Role for the new person" value={role} onChange={(event) => setRole(event.target.value as MemberRole)}>
                {MEMBER_ROLES.map((value) => (
                  <option key={value} value={value}>
                    {ROLE_LABELS[value]}
                  </option>
                ))}
              </select>
              <button type="submit" className="button primary" disabled={addMember.isPending || email.trim() === ''}>
                Add
              </button>
            </div>
            {addMember.isError && (
              <p className="form-error" role="alert">
                {describeAddError(addMember.error)}
              </p>
            )}
          </form>
        </section>
      </div>
    </dialog>
  )
}
