import type { ReactNode } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'

import { useLogout, useMe } from '../api/hooks.ts'
import { loginUrl } from '../auth/redirect.ts'

/** The bar at the top of every page: brand on the left, page actions and the account on the right. */
export function AppHeader({ children }: { children?: ReactNode }) {
  const me = useMe()
  const logout = useLogout()
  const navigate = useNavigate()
  const location = useLocation()
  const user = me.data
  // The sign-in and registration pages ARE the way to sign in; offering a link to themselves is noise.
  const onAuthPage = location.pathname === '/login' || location.pathname === '/register'

  return (
    <header className="app-header">
      <Link to="/" className="brand">
        Collaborative Editor
      </Link>
      <div className="header-actions">
        {children}
        {user ? (
          <>
            <span className="who" title={user.email}>
              {user.display_name}
            </span>
            <button
              type="button"
              className="button"
              disabled={logout.isPending}
              onClick={() => {
                // Offline, anything typed since the connection dropped has not reached the server, and
                // signing out erases the copy saved on this device. Say so before doing it.
                if (
                  !navigator.onLine &&
                  !window.confirm(
                    'You are offline. Signing out erases the copies of your documents saved on this device, including any changes that have not synced yet. Sign out anyway?',
                  )
                ) {
                  return
                }
                logout.mutate(undefined, { onSuccess: () => void navigate('/login') })
              }}
            >
              Sign out
            </button>
            {logout.isError && (
              <span className="form-error" role="alert">
                Could not sign out. Check your connection and try again.
              </span>
            )}
          </>
        ) : (
          me.isSuccess &&
          !onAuthPage && (
            <Link to={loginUrl(`${location.pathname}${location.search}`)} className="button">
              Sign in
            </Link>
          )
        )}
      </div>
    </header>
  )
}
