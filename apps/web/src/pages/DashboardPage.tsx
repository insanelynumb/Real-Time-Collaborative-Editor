import { Link, useNavigate } from 'react-router'

import { describeError } from '../api/describe.ts'
import { useCreateDocument, useDeleteDocument, useDocuments } from '../api/hooks.ts'
import { AppHeader } from '../components/AppHeader.tsx'
import { RoleBadge } from '../components/RoleBadge.tsx'

export function DashboardPage() {
  const documents = useDocuments()
  const create = useCreateDocument()
  const remove = useDeleteDocument()
  const navigate = useNavigate()

  const createNew = () => create.mutate(undefined, { onSuccess: (document) => void navigate(`/d/${document.id}`) })

  const confirmDelete = (id: string, title: string) => {
    if (window.confirm(`Delete “${title}”? Nobody will be able to open it any more.`)) remove.mutate(id)
  }

  return (
    <>
      <AppHeader>
        <button type="button" className="button primary" disabled={create.isPending} onClick={createNew}>
          {create.isPending ? 'Creating…' : 'New document'}
        </button>
      </AppHeader>

      <main className="page">
        <h1>Your documents</h1>

        {create.isError && (
          <p className="form-error" role="alert">
            {describeError(create.error)}
          </p>
        )}
        {remove.isError && (
          <p className="form-error" role="alert">
            {describeError(remove.error)}
          </p>
        )}

        {documents.isPending && <p className="loading">Loading your documents…</p>}

        {documents.isError && (
          <div role="alert">
            <p>{describeError(documents.error)}</p>
            <button type="button" className="button" onClick={() => void documents.refetch()}>
              Try again
            </button>
          </div>
        )}

        {documents.isSuccess && documents.data.length === 0 && (
          <p className="empty">You have no documents yet. Create one to get started.</p>
        )}

        {documents.isSuccess && documents.data.length > 0 && (
          <ul className="doc-list">
            {documents.data.map((document) => (
              <li key={document.id} className="doc-row">
                <div className="doc-main">
                  <Link to={`/d/${document.id}`} className="doc-title">
                    {document.title}
                  </Link>
                  <span className="doc-meta">
                    {document.role === 'owner' ? 'You' : document.owner_name} · updated{' '}
                    {new Date(document.updated_at).toLocaleDateString()}
                  </span>
                </div>
                <RoleBadge role={document.role} />
                {document.role === 'owner' && (
                  <button
                    type="button"
                    className="button danger"
                    aria-label={`Delete ${document.title}`}
                    disabled={remove.isPending}
                    onClick={() => confirmDelete(document.id, document.title)}
                  >
                    Delete
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </main>
    </>
  )
}
