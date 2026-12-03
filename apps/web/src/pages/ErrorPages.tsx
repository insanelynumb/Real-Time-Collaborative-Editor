import { Link } from 'react-router'

import { ApiError } from '../api/client.ts'
import { loginUrl } from '../auth/redirect.ts'

export function NotFoundPage() {
  return (
    <main className="message">
      <h1>Page not found</h1>
      <p>There is nothing at this address.</p>
      <p>
        <Link to="/">Go to your documents</Link>
      </p>
    </main>
  )
}

export function InvalidLinkPage() {
  return (
    <main className="message">
      <h1>That document link is not valid</h1>
      <p>Document links look like <code>/d/</code> followed by a long id. Check that the whole link was copied.</p>
      <p>
        <Link to="/">Go to your documents</Link>
      </p>
    </main>
  )
}

/** Why a document could not be opened. */
export type DocumentProblem = 'login-required' | 'no-access' | 'not-found' | 'unavailable'

/** What an API failure from "fetch this document" means for the person looking at the screen. */
export function problemFromError(error: unknown): DocumentProblem {
  if (error instanceof ApiError) {
    if (error.status === 401) return 'login-required'
    if (error.status === 403) return 'no-access'
    if (error.status === 404) return 'not-found'
  }
  return 'unavailable'
}

export function DocumentProblemPage({
  problem,
  returnTo,
  onRetry,
}: {
  problem: DocumentProblem
  /** Where to come back to after signing in. */
  returnTo: string
  onRetry?: () => void
}) {
  switch (problem) {
    case 'login-required':
      return (
        <main className="message" role="alert">
          <h1>Sign in to open this document</h1>
          <p>This document is not open to everyone. Sign in with an account that has been given access.</p>
          <p>
            <Link className="button primary" to={loginUrl(returnTo)}>
              Sign in
            </Link>
          </p>
        </main>
      )
    case 'no-access':
      return (
        <main className="message" role="alert">
          <h1>You do not have access to this document</h1>
          <p>Ask its owner to share it with you. If you had access before, it may have been removed.</p>
          <p>
            <Link to="/">Go to your documents</Link>
          </p>
        </main>
      )
    case 'not-found':
      return (
        <main className="message" role="alert">
          <h1>This document does not exist</h1>
          <p>It may have been deleted, or the link may be wrong.</p>
          <p>
            <Link to="/">Go to your documents</Link>
          </p>
        </main>
      )
    case 'unavailable':
      return (
        <main className="message" role="alert">
          <h1>We could not open this document right now</h1>
          <p>The server could not be reached, or could not check your access. This is usually temporary.</p>
          {onRetry && (
            <p>
              <button type="button" className="button primary" onClick={onRetry}>
                Try again
              </button>
            </p>
          )}
        </main>
      )
  }
}
