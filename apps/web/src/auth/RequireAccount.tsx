import type { ReactNode } from 'react'
import { Navigate, useLocation } from 'react-router'

import { useMe } from '../api/hooks.ts'
import { loginUrl } from './redirect.ts'

/** Shows its children only to a signed-in person; everyone else is sent to sign in, then back here. */
export function RequireAccount({ children }: { children: ReactNode }) {
  const me = useMe()
  const location = useLocation()

  if (me.isPending) return <p className="loading page">Loading…</p>
  if (me.isError) {
    return (
      <main className="message" role="alert">
        <h1>Something went wrong</h1>
        <p>We could not check whether you are signed in.</p>
        <button type="button" className="button" onClick={() => void me.refetch()}>
          Try again
        </button>
      </main>
    )
  }
  if (me.data === null) return <Navigate to={loginUrl(`${location.pathname}${location.search}`)} replace />
  return children
}
