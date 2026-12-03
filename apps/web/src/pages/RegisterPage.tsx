import { useState, type FormEvent } from 'react'
import { Link, Navigate, useSearchParams } from 'react-router'

import { describeError, fieldErrors } from '../api/describe.ts'
import { useMe, useRegister } from '../api/hooks.ts'
import { safeNext } from '../auth/redirect.ts'
import { AppHeader } from '../components/AppHeader.tsx'

function FieldProblems({ id, messages }: { id: string; messages: string[] }) {
  if (messages.length === 0) return null
  return (
    <ul id={id} className="field-error" role="alert">
      {messages.map((message) => (
        <li key={message}>{message}</li>
      ))}
    </ul>
  )
}

export function RegisterPage() {
  const me = useMe()
  const register = useRegister()
  const [params] = useSearchParams()
  const next = safeNext(params.get('next'))
  const [displayName, setDisplayName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')

  if (me.data) return <Navigate to={next} replace />

  const submit = (event: FormEvent) => {
    event.preventDefault()
    register.mutate({ email, password, display_name: displayName })
  }

  const nameProblems = fieldErrors(register.error, 'display_name')
  const emailProblems = fieldErrors(register.error, 'email')
  const passwordProblems = fieldErrors(register.error, 'password')
  // Problems the server did not attach to a field (an email already in use, registration closed...).
  const general = register.isError && nameProblems.length + emailProblems.length + passwordProblems.length === 0

  return (
    <>
      <AppHeader />
      <main className="auth-page">
        <h1>Create an account</h1>
        <form onSubmit={submit} className="form" noValidate>
          <label htmlFor="name">Your name</label>
          <input
            id="name"
            autoComplete="name"
            required
            maxLength={80}
            aria-invalid={nameProblems.length > 0}
            aria-describedby={nameProblems.length > 0 ? 'name-problems' : undefined}
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
          />
          <FieldProblems id="name-problems" messages={nameProblems} />

          <label htmlFor="email">Email</label>
          <input
            id="email"
            type="email"
            autoComplete="email"
            required
            aria-invalid={emailProblems.length > 0}
            aria-describedby={emailProblems.length > 0 ? 'email-problems' : undefined}
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
          <FieldProblems id="email-problems" messages={emailProblems} />

          <label htmlFor="password">Password</label>
          <input
            id="password"
            type="password"
            autoComplete="new-password"
            required
            aria-invalid={passwordProblems.length > 0}
            aria-describedby={`password-hint${passwordProblems.length > 0 ? ' password-problems' : ''}`}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
          <p id="password-hint" className="hint">
            At least 10 characters. A few random words make a strong password.
          </p>
          <FieldProblems id="password-problems" messages={passwordProblems} />

          {general && (
            <p className="form-error" role="alert">
              {describeError(register.error)}
            </p>
          )}

          <button type="submit" className="button primary" disabled={register.isPending}>
            {register.isPending ? 'Creating account…' : 'Create account'}
          </button>
        </form>
        <p>
          Already have an account? <Link to={`/login?next=${encodeURIComponent(next)}`}>Sign in</Link>
        </p>
      </main>
    </>
  )
}
