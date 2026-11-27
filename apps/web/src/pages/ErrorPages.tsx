import { Link } from 'react-router'

export function NotFoundPage() {
  return (
    <main className="message">
      <h1>Page not found</h1>
      <p>There is nothing at this address.</p>
      <p>
        <Link to="/">Start a new document</Link>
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
        <Link to="/">Start a new document</Link>
      </p>
    </main>
  )
}
