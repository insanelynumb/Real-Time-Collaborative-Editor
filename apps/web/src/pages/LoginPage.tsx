import { useState, type FormEvent } from 'react'
import { Link, Navigate, useSearchParams } from 'react-router'

import { describeError } from '../api/describe.ts'
import { useLogin, useMe } from '../api/hooks.ts'
import { safeNext } from '../auth/redirect.ts'
import { AppHeader } from '../components/AppHeader.tsx'

export function LoginPage() {
  const me = useMe()
  const login = useLogin()
  const [params] = useSearchParams()
  const next = safeNext(params.get('next'))
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')

  // Already signed in (or just became so): continue to where they were headed.
  if (me.data) return <Navigate to={next} replace />

  const submit = (event: FormEvent) => {
    event.preventDefault()
    login.mutate({ email, password })
  }

  return (
    <>
      <AppHeader />
      <main className="auth-page">
        <h1>Sign in</h1>
        <form onSubmit={submit} className="form" noValidate>
          <label htmlFor="email">Email</label>
          <input
            id="email"
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />

          <label htmlFor="password">Password</label>
          <input
            id="password"
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />

          {login.isError && (
            <p className="form-error" role="alert">
              {describeError(login.error)}
            </p>
          )}

          <button type="submit" className="button primary" disabled={login.isPending}>
            {login.isPending ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
        <p>
          New here? <Link to={`/register?next=${encodeURIComponent(next)}`}>Create an account</Link>
        </p>
      </main>
    </>
  )
}
