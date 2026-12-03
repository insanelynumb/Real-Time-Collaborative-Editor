import { COLLAB_FIELD } from '@collab/editor-schema'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
import { MemoryRouter, useLocation } from 'react-router'
import { IndexeddbPersistence } from 'y-indexeddb'
import type { Awareness } from 'y-protocols/awareness'
import * as Y from 'yjs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import App from './App.tsx'
import { cacheDocument, cacheMe, listCachedDocuments, localDatabaseName, noteLocalCopy, readCachedDocument, readCachedMe } from './offline/localStore.ts'
import { FRIEND, FakeApi, OWNER, apiError } from './test/fakeApi.ts'

// The real provider is exercised against a real server by the sync service's tests (and in a real
// browser). Here a fake lets us drive every connection state deterministically.
interface FakeProviderConfig {
  url: string
  name: string
  document: Y.Doc
  flushDelay?: number
  token: () => Promise<string>
  onStatus: (data: { status: 'connecting' | 'connected' | 'disconnected' }) => void
  onSynced: (data: { state: boolean }) => void
  onUnsyncedChanges: (data: { number: number }) => void
  onAuthenticated: (data: { scope: string }) => void
  onAuthenticationFailed: (data: { reason: string }) => void
}
interface FakeProvider {
  config: FakeProviderConfig
  destroyed: boolean
  awareness: Awareness
  emit: (event: string, payload: unknown) => void
}
const fake = vi.hoisted(() => ({ instances: [] as FakeProvider[] }))

vi.mock('@hocuspocus/provider', async () => {
  const { Awareness: RealAwareness } = await import('y-protocols/awareness')
  return {
    HocuspocusProvider: class {
      config: FakeProviderConfig
      destroyed = false
      awareness: Awareness
      private listeners = new Map<string, Set<(payload: unknown) => void>>()
      constructor(config: FakeProviderConfig) {
        this.config = config
        this.awareness = new RealAwareness(config.document)
        fake.instances.push(this)
      }
      on(event: string, listener: (payload: unknown) => void) {
        this.listeners.set(event, (this.listeners.get(event) ?? new Set()).add(listener))
      }
      off(event: string, listener: (payload: unknown) => void) {
        this.listeners.get(event)?.delete(listener)
      }
      emit(event: string, payload: unknown) {
        for (const listener of this.listeners.get(event) ?? []) listener(payload)
      }
      destroy() {
        this.destroyed = true
        this.awareness.destroy()
      }
    },
  }
})

const DOC = '92238aaf-14af-4afd-b598-b6fba615ae83'
let api: FakeApi

function LocationProbe() {
  const location = useLocation()
  return <output data-testid="path">{`${location.pathname}${location.search}`}</output>
}

function renderApp(path: string, { strict = false } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const tree = (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <App />
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>
  )
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree)
}

const path = () => screen.getByTestId('path').textContent
/** The provider the page is currently using (the most recently created one). */
const live = () => fake.instances[fake.instances.length - 1] as FakeProvider
const emit = (fn: () => void) => act(fn)
const editor = () => screen.getByRole('textbox', { name: 'Document' })
const toolbar = () => screen.queryByRole('toolbar', { name: 'Formatting' })

beforeEach(() => {
  fake.instances.length = 0
  api = new FakeApi()
  api.install()
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

/** Open a document as `role` and bring the (fake) connection up to the first sync. */
async function openAs(role: 'owner' | 'editor' | 'commenter' | 'viewer', scope?: 'read-write' | 'readonly') {
  api.user = OWNER
  api.addDocument({ id: DOC, title: 'Plan', role })
  const view = renderApp(`/d/${DOC}`)
  await waitFor(() => expect(fake.instances).toHaveLength(1))
  emit(() => {
    live().config.onStatus({ status: 'connected' })
    if (scope) live().config.onAuthenticated({ scope })
    live().config.onSynced({ state: true })
  })
  await screen.findByRole('textbox', { name: 'Document' })
  return view
}

describe('signing in', () => {
  it('sends a signed-out visitor to the sign-in page, remembering where they were going', async () => {
    renderApp('/')

    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument()
    expect(path()).toBe('/login?next=%2F')
  })

  it('signs in, then continues to where the visitor was headed', async () => {
    const user = userEvent.setup()
    api.addDocument({ id: DOC, title: 'Plan' })
    renderApp(`/login?next=${encodeURIComponent(`/d/${DOC}`)}`)

    await user.type(await screen.findByLabelText('Email'), OWNER.email)
    await user.type(screen.getByLabelText('Password'), 'correct horse battery')
    await user.click(screen.getByRole('button', { name: 'Sign in' }))

    await waitFor(() => expect(path()).toBe(`/d/${DOC}`))
    expect(api.callsTo('POST', '/api/auth/login')[0]?.body).toEqual({ email: OWNER.email, password: 'correct horse battery' })
  })

  it.each([
    ['another site', 'https://evil.example'],
    ['a protocol-relative URL', '//evil.example'],
  ])('ignores a hostile next parameter pointing to %s', async (_label, next) => {
    const user = userEvent.setup()
    renderApp(`/login?next=${encodeURIComponent(next)}`)

    await user.type(await screen.findByLabelText('Email'), OWNER.email)
    await user.type(screen.getByLabelText('Password'), 'correct horse battery')
    await user.click(screen.getByRole('button', { name: 'Sign in' }))

    expect(await screen.findByRole('heading', { name: 'Your documents' })).toBeInTheDocument()
    expect(path()).toBe('/')
  })

  it('says so when the email or password is wrong, without saying which', async () => {
    const user = userEvent.setup()
    renderApp('/login')

    await user.type(await screen.findByLabelText('Email'), OWNER.email)
    await user.type(screen.getByLabelText('Password'), 'wrong')
    await user.click(screen.getByRole('button', { name: 'Sign in' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('That email and password do not match.')
    expect(path()).toBe('/login')
  })

  it('tells the visitor how long to wait when they are rate limited', async () => {
    const user = userEvent.setup()
    api.once('POST /api/auth/login', { status: 429, body: { code: 'rate_limited', detail: 'x' }, headers: { 'Retry-After': '30' } })
    renderApp('/login')

    await user.type(await screen.findByLabelText('Email'), OWNER.email)
    await user.type(screen.getByLabelText('Password'), 'correct horse battery')
    await user.click(screen.getByRole('button', { name: 'Sign in' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('wait about 30 seconds')
  })

  it('does not show the sign-in form to someone who is already signed in', async () => {
    api.user = OWNER
    renderApp('/login')

    expect(await screen.findByRole('heading', { name: 'Your documents' })).toBeInTheDocument()
  })

  it('does not offer a "Sign in" link on the sign-in page itself', async () => {
    renderApp('/login')

    await screen.findByRole('heading', { name: 'Sign in' })
    expect(screen.queryByRole('link', { name: 'Sign in' })).not.toBeInTheDocument()
  })
})

describe('creating an account', () => {
  it('registers, signs the person in, and carries on', async () => {
    const user = userEvent.setup()
    renderApp('/register')

    await user.type(await screen.findByLabelText('Your name'), 'Ada Lovelace')
    await user.type(screen.getByLabelText('Email'), 'ada@example.com')
    await user.type(screen.getByLabelText('Password'), 'a long enough password')
    await user.click(screen.getByRole('button', { name: 'Create account' }))

    expect(await screen.findByRole('heading', { name: 'Your documents' })).toBeInTheDocument()
    expect(api.callsTo('POST', '/api/auth/register')[0]?.body).toEqual({
      display_name: 'Ada Lovelace',
      email: 'ada@example.com',
      password: 'a long enough password',
    })
  })

  it('shows each problem next to the field it belongs to', async () => {
    const user = userEvent.setup()
    api.once(
      'POST /api/auth/register',
      apiError(422, 'weak_password', 'Please choose a stronger password.', {
        fields: { password: ['This password is too common.'] },
      }),
    )
    renderApp('/register')

    await user.type(await screen.findByLabelText('Your name'), 'Ada')
    await user.type(screen.getByLabelText('Email'), 'ada@example.com')
    await user.type(screen.getByLabelText('Password'), 'password123')
    await user.click(screen.getByRole('button', { name: 'Create account' }))

    const password = screen.getByLabelText('Password')
    expect(await screen.findByText('This password is too common.')).toBeInTheDocument()
    expect(password).toHaveAttribute('aria-invalid', 'true')
    expect(password).toHaveAccessibleDescription(/This password is too common/)
  })

  it('says when the email is already used', async () => {
    const user = userEvent.setup()
    api.once('POST /api/auth/register', apiError(409, 'email_taken', 'An account with that email already exists.'))
    renderApp('/register')

    await user.type(await screen.findByLabelText('Your name'), 'Ada')
    await user.type(screen.getByLabelText('Email'), 'ada@example.com')
    await user.type(screen.getByLabelText('Password'), 'a long enough password')
    await user.click(screen.getByRole('button', { name: 'Create account' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('already exists')
  })
})

describe('the dashboard', () => {
  it('lists the documents with the role the person has on each', async () => {
    api.user = OWNER
    api.addDocument({ id: DOC, title: 'My plan', role: 'owner' })
    api.addDocument({ id: crypto.randomUUID(), title: 'Fran’s notes', role: 'commenter', owner_name: FRIEND.display_name })
    renderApp('/')

    const mine = (await screen.findByRole('link', { name: 'My plan' })).closest('li')!
    expect(within(mine).getByText('Owner')).toBeInTheDocument()
    expect(within(mine).getByRole('button', { name: 'Delete My plan' })).toBeInTheDocument()

    const shared = screen.getByRole('link', { name: 'Fran’s notes' }).closest('li')!
    expect(within(shared).getByText('Can comment')).toBeInTheDocument()
    expect(within(shared).getByText(/Fran Friend/)).toBeInTheDocument()
    expect(within(shared).queryByRole('button', { name: /Delete/ })).not.toBeInTheDocument() // only owners delete
  })

  it('says so when there are no documents', async () => {
    api.user = OWNER
    renderApp('/')

    expect(await screen.findByText(/no documents yet/i)).toBeInTheDocument()
  })

  it('creates a document on the server and opens it', async () => {
    const user = userEvent.setup()
    api.user = OWNER
    renderApp('/')

    await user.click(await screen.findByRole('button', { name: 'New document' }))

    await waitFor(() => expect(path()).toMatch(/^\/d\/[0-9a-f-]{36}$/))
    expect(api.callsTo('POST', '/api/documents')).toHaveLength(1)
  })

  it('asks before deleting, and does nothing if the person says no', async () => {
    const user = userEvent.setup()
    api.user = OWNER
    api.addDocument({ id: DOC, title: 'My plan' })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    renderApp('/')

    await user.click(await screen.findByRole('button', { name: 'Delete My plan' }))

    expect(confirm).toHaveBeenCalled()
    expect(api.callsTo('DELETE', /\/api\/documents\//)).toHaveLength(0)
    expect(screen.getByRole('link', { name: 'My plan' })).toBeInTheDocument()
  })

  it('deletes after confirmation and the document disappears from the list', async () => {
    const user = userEvent.setup()
    api.user = OWNER
    api.addDocument({ id: DOC, title: 'My plan' })
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    renderApp('/')

    await user.click(await screen.findByRole('button', { name: 'Delete My plan' }))

    await waitFor(() => expect(screen.queryByRole('link', { name: 'My plan' })).not.toBeInTheDocument())
    expect(api.callsTo('DELETE', `/api/documents/${DOC}`)).toHaveLength(1)
  })

  it('signs out, and the next person to sign in never sees the previous person’s documents', async () => {
    const user = userEvent.setup()
    api.user = OWNER
    api.addDocument({ id: DOC, title: 'Olive’s private plan' })
    renderApp('/')
    expect(await screen.findByRole('link', { name: 'Olive’s private plan' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Sign out' }))
    await screen.findByRole('heading', { name: 'Sign in' })

    api.documents.clear() // Fran has no documents
    await user.type(screen.getByLabelText('Email'), FRIEND.email)
    await user.type(screen.getByLabelText('Password'), 'correct horse battery')
    await user.click(screen.getByRole('button', { name: 'Sign in' }))

    expect(await screen.findByText(/no documents yet/i)).toBeInTheDocument()
    expect(screen.queryByText('Olive’s private plan')).not.toBeInTheDocument()
  })
})

describe('opening a document: who may', () => {
  it.each([
    ['text that is not an id', '/d/not-a-uuid'],
    ['a browser asking for the favicon (the old app created a "room" for it)', '/d/favicon.ico'],
    ['an uppercase UUID, which would split one document in two', `/d/${DOC.toUpperCase()}`],
  ])('shows an invalid-link page and contacts nothing for %s', (_label, url) => {
    api.user = OWNER
    renderApp(url)

    expect(screen.getByRole('heading', { name: /not valid/i })).toBeInTheDocument()
    expect(fake.instances).toHaveLength(0)
    expect(api.callsTo('GET', /documents/)).toHaveLength(0)
  })

  it('shows a not-found page for unknown paths', () => {
    renderApp('/nowhere')

    expect(screen.getByRole('heading', { name: /page not found/i })).toBeInTheDocument()
  })

  it('asks a signed-out visitor to sign in, and brings them back after', async () => {
    api.addDocument({ id: DOC })
    api.once(`GET /api/documents/${DOC}`, apiError(401, 'login_required', 'Sign in to open this document.'))
    renderApp(`/d/${DOC}`)

    const link = await screen.findByRole('link', { name: 'Sign in', description: '' }).catch(() => null)
    const signIn = link ?? screen.getAllByRole('link', { name: 'Sign in' })[0]!
    expect(await screen.findByRole('heading', { name: /sign in to open/i })).toBeInTheDocument()
    expect(signIn).toHaveAttribute('href', `/login?next=${encodeURIComponent(`/d/${DOC}`)}`)
    expect(fake.instances).toHaveLength(0) // never even tried the sync service
  })

  it('explains when the person is signed in but has no access, and connects to nothing', async () => {
    api.user = FRIEND
    api.once(`GET /api/documents/${DOC}`, apiError(403, 'no_access', 'You do not have access to this document.'))
    renderApp(`/d/${DOC}`)

    expect(await screen.findByRole('heading', { name: /do not have access/i })).toBeInTheDocument()
    expect(fake.instances).toHaveLength(0)
    expect(api.callsTo('POST', /ticket/)).toHaveLength(0)
  })

  it('says when the document does not exist', async () => {
    api.user = OWNER
    renderApp(`/d/${DOC}`)

    expect(await screen.findByRole('heading', { name: /does not exist/i })).toBeInTheDocument()
    expect(fake.instances).toHaveLength(0)
  })

  it('offers to try again when the server could not be reached', async () => {
    const user = userEvent.setup()
    api.user = OWNER
    api.addDocument({ id: DOC })
    api.failOnce(`GET /api/documents/${DOC}`)
    renderApp(`/d/${DOC}`)

    await user.click(await screen.findByRole('button', { name: 'Try again' }))

    await waitFor(() => expect(fake.instances).toHaveLength(1))
  })
})

describe('opening a document: connecting', () => {
  it('connects to the sync service for that document, asking the API for a fresh ticket each time', async () => {
    api.user = OWNER
    api.addDocument({ id: DOC })
    renderApp(`/d/${DOC}`)
    await waitFor(() => expect(fake.instances).toHaveLength(1))

    expect(live().config.name).toBe(DOC)
    expect(live().config.url).toBe('ws://localhost:1234')

    // The provider calls `token` on every connect and reconnect; each call must be a NEW ticket request.
    expect(api.callsTo('POST', /ticket/)).toHaveLength(0)
    expect(await live().config.token()).toBe(`ticket-for-${DOC}`)
    expect(await live().config.token()).toBe(`ticket-for-${DOC}`)
    expect(api.callsTo('POST', `/api/documents/${DOC}/ticket`)).toHaveLength(2)
  })

  it('shows a loading state, and mounts the editor only AFTER the first sync', async () => {
    api.user = OWNER
    api.addDocument({ id: DOC })
    renderApp(`/d/${DOC}`)
    await waitFor(() => expect(fake.instances).toHaveLength(1))

    expect(screen.getByText('Loading document…')).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Document' })).not.toBeInTheDocument()

    emit(() => live().config.onSynced({ state: true }))

    expect(await screen.findByRole('textbox', { name: 'Document' })).toBeInTheDocument()
    expect(screen.queryByText('Loading document…')).not.toBeInTheDocument()
  })

  it('reflects the connection state to the user', async () => {
    await openAs('owner', 'read-write')

    expect(screen.getByText('All changes synced')).toBeInTheDocument()

    emit(() => live().config.onUnsyncedChanges({ number: 3 }))
    expect(screen.getByText('Syncing…')).toBeInTheDocument()

    emit(() => live().config.onStatus({ status: 'disconnected' }))
    // The owner is signed in, so a copy is being saved on this device (fake IndexedDB in tests).
    expect(await screen.findByText(/saved on this device/i)).toBeInTheDocument()
    expect(editor()).toBeInTheDocument() // the editor stays on screen while offline

    emit(() => {
      live().config.onStatus({ status: 'connected' })
      live().config.onUnsyncedChanges({ number: 0 })
    })
    expect(screen.getByText('All changes synced')).toBeInTheDocument()
  })

  it('does not claim offline edits are saved on the device when the device cannot keep a copy', async () => {
    vi.stubGlobal('indexedDB', undefined)
    await openAs('owner', 'read-write')

    emit(() => live().config.onStatus({ status: 'disconnected' }))

    expect(await screen.findByText(/held in this tab/i)).toBeInTheDocument()
    expect(screen.queryByText(/saved on this device/i)).not.toBeInTheDocument()
  })

  it('closes the connection when the page is left', async () => {
    const { unmount } = await openAs('owner')
    const provider = live()

    unmount()

    expect(provider.destroyed).toBe(true)
  })

  it('opens exactly one connection under React StrictMode (effects run twice in development)', async () => {
    api.user = OWNER
    api.addDocument({ id: DOC })
    renderApp(`/d/${DOC}`, { strict: true })

    await waitFor(() => expect(fake.instances.length).toBeGreaterThan(0))
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(fake.instances.filter((instance) => !instance.destroyed)).toHaveLength(1)
  })

  it('moves to another document by closing the connection and opening a new one', async () => {
    const user = userEvent.setup()
    api.user = OWNER
    api.addDocument({ id: DOC })
    renderApp(`/d/${DOC}`)
    await waitFor(() => expect(fake.instances).toHaveLength(1))
    const first = live()

    await user.click(screen.getByRole('link', { name: 'Collaborative Editor' }))
    await screen.findByRole('heading', { name: 'Your documents' })

    expect(first.destroyed).toBe(true)
  })
})

describe('what the server grants', () => {
  it('a person who may edit gets the toolbar and an editable document', async () => {
    await openAs('editor', 'read-write')

    expect(toolbar()).toBeInTheDocument()
    expect(editor()).toHaveAttribute('contenteditable', 'true')
    expect(screen.queryByText(/not edit it/)).not.toBeInTheDocument()
  })

  it('a viewer sees the text, with no toolbar, no editing and a note saying why', async () => {
    await openAs('viewer', 'readonly')

    expect(toolbar()).not.toBeInTheDocument()
    expect(editor()).toHaveAttribute('contenteditable', 'false')
    expect(screen.getByText('You can read this document but not edit it.')).toBeInTheDocument()
  })

  it('treats the document as read-only until the server says otherwise (safe default)', async () => {
    await openAs('viewer') // the REST role says viewer; no server scope has arrived yet

    expect(toolbar()).not.toBeInTheDocument()
    expect(editor()).toHaveAttribute('contenteditable', 'false')
  })

  it('the server’s decision wins over the role the page was first shown', async () => {
    await openAs('editor', 'readonly') // the API said editor, but the connection was granted read-only

    expect(toolbar()).not.toBeInTheDocument()
    expect(editor()).toHaveAttribute('contenteditable', 'false')
  })

  it('follows a role change that arrives while the document is open', async () => {
    await openAs('editor', 'read-write')
    expect(toolbar()).toBeInTheDocument()

    // The owner demotes this person; the connection comes back with the new, read-only scope.
    emit(() => live().config.onAuthenticated({ scope: 'readonly' }))
    expect(toolbar()).not.toBeInTheDocument()
    expect(editor()).toHaveAttribute('contenteditable', 'false')

    emit(() => live().config.onAuthenticated({ scope: 'read-write' }))
    expect(toolbar()).toBeInTheDocument()
    expect(editor()).toHaveAttribute('contenteditable', 'true')
  })

  it('refreshes the role shown on the page when the granted access changes', async () => {
    await openAs('editor', 'read-write')
    const before = api.callsTo('GET', `/api/documents/${DOC}`).length

    emit(() => live().config.onAuthenticated({ scope: 'readonly' }))

    await waitFor(() => expect(api.callsTo('GET', `/api/documents/${DOC}`).length).toBe(before + 1))
  })
})

describe('when access is lost or cannot be checked', () => {
  it('replaces the document with an explanation as soon as access is removed, so nothing stays on screen', async () => {
    await openAs('editor', 'read-write')
    api.once(`POST /api/documents/${DOC}/ticket`, apiError(403, 'no_access', 'You do not have access to this document.'))

    // The server dropped the connection; the provider asks for a new ticket and is refused.
    await live().config.token().catch(() => undefined)
    emit(() => live().config.onAuthenticationFailed({ reason: 'Failed to get token during sendToken(): ApiError' }))

    expect(await screen.findByRole('heading', { name: /do not have access/i })).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Document' })).not.toBeInTheDocument()
    // Nothing about the document may stay on screen for someone who lost access, not even its title.
    expect(screen.queryByRole('textbox', { name: 'Document title' })).not.toBeInTheDocument()
    expect(screen.queryByDisplayValue('Plan')).not.toBeInTheDocument()
  })

  it('removes the document from a READ-ONLY visitor whose link access was switched off (they have no unsent work to protect)', async () => {
    await openAs('viewer', 'readonly')
    api.once(`POST /api/documents/${DOC}/ticket`, apiError(401, 'login_required', 'Sign in to open this document.'))

    await live().config.token().catch(() => undefined)
    emit(() => live().config.onAuthenticationFailed({ reason: 'Failed to get token during sendToken(): ApiError' }))

    expect(await screen.findByRole('heading', { name: /sign in to open this document/i })).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Document' })).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Plan' })).not.toBeInTheDocument()
  })

  it('stops reconnecting once access is definitely gone (every attempt would only be refused again)', async () => {
    await openAs('editor', 'read-write')
    const provider = live()
    api.once(`POST /api/documents/${DOC}/ticket`, apiError(403, 'no_access', 'You do not have access to this document.'))

    await live().config.token().catch(() => undefined)
    emit(() => live().config.onAuthenticationFailed({ reason: 'Failed to get token during sendToken(): ApiError' }))

    await waitFor(() => expect(provider.destroyed).toBe(true))
  })

  it('keeps trying when the access check merely could not be reached (that may pass)', async () => {
    await openAs('editor', 'read-write')
    const provider = live()
    api.failNextWithNetworkError = true

    await live().config.token().catch(() => undefined)
    emit(() => live().config.onAuthenticationFailed({ reason: 'Failed to get token during sendToken(): ApiError' }))
    await screen.findByText(/could not confirm your access/i)
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(provider.destroyed).toBe(false)
  })

  it('after a session ended, "Try again" starts a new connection with the SAME document, so the user’s edits survive', async () => {
    const user = userEvent.setup()
    await openAs('editor', 'read-write')
    const first = live()
    const ydocBefore = first.config.document
    api.once(`POST /api/documents/${DOC}/ticket`, apiError(401, 'login_required', 'You need to sign in.'))

    await live().config.token().catch(() => undefined)
    emit(() => live().config.onAuthenticationFailed({ reason: 'Failed to get token during sendToken(): ApiError' }))
    await waitFor(() => expect(first.destroyed).toBe(true)) // stopped: it would only be refused again
    await user.click(await screen.findByRole('button', { name: 'Try again' }))

    await waitFor(() => expect(fake.instances).toHaveLength(2))
    expect(live().config.document).toBe(ydocBefore)
    expect(live().destroyed).toBe(false)
  })

  it('keeps the text and offers to sign in again when the session ended mid-edit (nothing is lost)', async () => {
    await openAs('editor', 'read-write')
    api.once(`POST /api/documents/${DOC}/ticket`, apiError(401, 'login_required', 'You need to sign in.'))

    await live().config.token().catch(() => undefined)
    emit(() => live().config.onAuthenticationFailed({ reason: 'Failed to get token during sendToken(): ApiError' }))

    const banner = await screen.findByText(/You were signed out/)
    await waitFor(() => expect(banner.closest('p')).toHaveTextContent('Your changes are saved on this device'))
    expect(within(banner.closest('p')!).getByRole('link')).toHaveAttribute('href', `/login?next=${encodeURIComponent(`/d/${DOC}`)}`)
    expect(editor()).toBeInTheDocument() // the user's work is still on screen
  })

  it('only claims the text is safe in this tab, not on the device, when the device cannot keep a copy', async () => {
    vi.stubGlobal('indexedDB', undefined) // a browser with no storage for us
    await openAs('editor', 'read-write')
    api.once(`POST /api/documents/${DOC}/ticket`, apiError(401, 'login_required', 'You need to sign in.'))

    await live().config.token().catch(() => undefined)
    emit(() => live().config.onAuthenticationFailed({ reason: 'Failed to get token during sendToken(): ApiError' }))

    const banner = await screen.findByText(/You were signed out/)
    expect(banner.closest('p')).toHaveTextContent('Your text is safe in this tab')
    expect(banner.closest('p')).not.toHaveTextContent('saved on this device')
  })

  it('keeps the text and offers to retry when the access check could not be reached', async () => {
    const user = userEvent.setup()
    await openAs('editor', 'read-write')
    const ydocBefore = live().config.document
    api.failNextWithNetworkError = true

    await live().config.token().catch(() => undefined)
    emit(() => live().config.onAuthenticationFailed({ reason: 'Failed to get token during sendToken(): ApiError' }))
    await user.click(await screen.findByRole('button', { name: 'Try again' }))

    // A new connection, syncing the SAME document: edits made meanwhile are merged, not lost.
    await waitFor(() => expect(fake.instances).toHaveLength(2))
    expect(live().config.document).toBe(ydocBefore)
    expect(fake.instances[0]?.destroyed).toBe(true)
    expect(editor()).toBeInTheDocument()
  })

  it.each([
    ['Forbidden', /do not have access/i],
    ['Unavailable', /could not open this document right now/i],
  ])('understands the sync service refusing a connection with "%s"', async (reason, heading) => {
    api.user = OWNER
    api.addDocument({ id: DOC })
    renderApp(`/d/${DOC}`)
    await waitFor(() => expect(fake.instances).toHaveLength(1))

    emit(() => live().config.onAuthenticationFailed({ reason }))

    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Document' })).not.toBeInTheDocument()
  })

  it('shows the raw reason for a refusal it does not recognise', async () => {
    api.user = OWNER
    api.addDocument({ id: DOC })
    renderApp(`/d/${DOC}`)
    await waitFor(() => expect(fake.instances).toHaveLength(1))

    emit(() => live().config.onAuthenticationFailed({ reason: 'Something New' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Something New')
  })
})

describe('the document title', () => {
  it('can be renamed by someone who may edit', async () => {
    const user = userEvent.setup()
    await openAs('owner', 'read-write')

    const field = screen.getByRole('textbox', { name: 'Document title' })
    await user.clear(field)
    await user.type(field, 'Q3 roadmap')
    await user.tab()

    await waitFor(() => expect(api.callsTo('PATCH', `/api/documents/${DOC}`)).toHaveLength(1))
    expect(api.callsTo('PATCH', `/api/documents/${DOC}`)[0]?.body).toEqual({ title: 'Q3 roadmap' })
  })

  it('does nothing when the title is left unchanged or emptied', async () => {
    const user = userEvent.setup()
    await openAs('owner', 'read-write')

    const field = screen.getByRole('textbox', { name: 'Document title' })
    await user.click(field)
    await user.tab()
    await user.clear(field)
    await user.tab()

    expect(api.callsTo('PATCH', `/api/documents/${DOC}`)).toHaveLength(0)
    expect(field).toHaveValue('Plan')
  })

  it('is plain text for someone who may only read', async () => {
    await openAs('viewer', 'readonly')

    expect(screen.queryByRole('textbox', { name: 'Document title' })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Plan' })).toBeInTheDocument()
  })
})

describe('sharing', () => {
  it('is offered to the owner only', async () => {
    await openAs('editor', 'read-write')

    expect(screen.queryByRole('button', { name: 'Share' })).not.toBeInTheDocument()
  })

  it('opens a dialog listing who has access', async () => {
    const user = userEvent.setup()
    api.members.set(DOC, [{ user_id: FRIEND.id, email: FRIEND.email, display_name: FRIEND.display_name, role: 'viewer' }])
    await openAs('owner', 'read-write')

    await user.click(screen.getByRole('button', { name: 'Share' }))

    const dialog = await screen.findByRole('dialog', { name: /Share “Plan”/ })
    expect(await within(dialog).findByText('Fran Friend')).toBeInTheDocument()
    expect(within(dialog).getByRole('combobox', { name: 'Role for Fran Friend' })).toHaveValue('viewer')
  })

  it('changes link access', async () => {
    const user = userEvent.setup()
    await openAs('owner', 'read-write')
    await user.click(screen.getByRole('button', { name: 'Share' }))
    const dialog = await screen.findByRole('dialog')

    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Link access' }), 'view')

    await waitFor(() => expect(api.callsTo('PATCH', `/api/documents/${DOC}`)).toHaveLength(1))
    expect(api.callsTo('PATCH', `/api/documents/${DOC}`)[0]?.body).toEqual({ link_access: 'view' })
    expect(await within(dialog).findByText(/even without an account/)).toBeInTheDocument()
  })

  it('adds a person by email with a chosen role', async () => {
    const user = userEvent.setup()
    await openAs('owner', 'read-write')
    await user.click(screen.getByRole('button', { name: 'Share' }))
    const dialog = await screen.findByRole('dialog')

    await user.type(within(dialog).getByLabelText('Add a person by email'), 'fran@example.com')
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Role for the new person' }), 'viewer')
    await user.click(within(dialog).getByRole('button', { name: 'Add' }))

    await waitFor(() => expect(api.callsTo('POST', `/api/documents/${DOC}/members`)).toHaveLength(1))
    expect(api.callsTo('POST', `/api/documents/${DOC}/members`)[0]?.body).toEqual({ email: 'fran@example.com', role: 'viewer' })
    expect(await within(dialog).findByText('Added Person')).toBeInTheDocument()
  })

  it('explains what to do when nobody has an account with that email', async () => {
    const user = userEvent.setup()
    await openAs('owner', 'read-write')
    await user.click(screen.getByRole('button', { name: 'Share' }))
    const dialog = await screen.findByRole('dialog')

    await user.type(within(dialog).getByLabelText('Add a person by email'), 'ghost@example.com')
    await user.click(within(dialog).getByRole('button', { name: 'Add' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent('No account uses that email address yet')
  })

  it('changes and removes a person', async () => {
    const user = userEvent.setup()
    api.members.set(DOC, [{ user_id: FRIEND.id, email: FRIEND.email, display_name: FRIEND.display_name, role: 'viewer' }])
    await openAs('owner', 'read-write')
    await user.click(screen.getByRole('button', { name: 'Share' }))
    const dialog = await screen.findByRole('dialog')

    await user.selectOptions(await within(dialog).findByRole('combobox', { name: 'Role for Fran Friend' }), 'editor')
    await waitFor(() => expect(api.callsTo('PATCH', `/api/documents/${DOC}/members/${FRIEND.id}`)).toHaveLength(1))
    expect(api.callsTo('PATCH', `/api/documents/${DOC}/members/${FRIEND.id}`)[0]?.body).toEqual({ role: 'editor' })

    await user.click(within(dialog).getByRole('button', { name: 'Remove Fran Friend' }))
    await waitFor(() => expect(api.callsTo('DELETE', `/api/documents/${DOC}/members/${FRIEND.id}`)).toHaveLength(1))
    expect(await within(dialog).findByText(/Nobody else has been added/)).toBeInTheDocument()
  })

  it('closes with the Close button', async () => {
    const user = userEvent.setup()
    await openAs('owner', 'read-write')
    await user.click(screen.getByRole('button', { name: 'Share' }))
    const dialog = await screen.findByRole('dialog')

    await user.click(within(dialog).getByRole('button', { name: 'Close' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })
})

describe('copy link', () => {
  const stubClipboard = (writeText: (text: string) => Promise<void>) =>
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

  it('copies the document link and confirms', async () => {
    const user = userEvent.setup()
    const writeText = vi.fn().mockResolvedValue(undefined)
    await openAs('owner')
    stubClipboard(writeText) // after userEvent.setup(), which installs its own clipboard

    await user.click(screen.getByRole('button', { name: 'Copy link' }))

    expect(writeText).toHaveBeenCalledWith(window.location.href)
    expect(await screen.findByText('Link copied')).toBeInTheDocument()
  })

  it('says so, instead of failing silently, when the browser refuses', async () => {
    const user = userEvent.setup()
    await openAs('owner')
    stubClipboard(() => Promise.reject(new Error('denied')))

    await user.click(screen.getByRole('button', { name: 'Copy link' }))

    expect(await screen.findByText(/could not copy/i)).toBeInTheDocument()
  })
})

describe('presence: who else is here', () => {
  const peopleList = () => screen.getByRole('list', { name: 'People in this document' })
  const somebody = (id: string, name: string, color = '#0f766e') => ({ user: { id, name, color } })

  /** Make another client appear in (or change in) the provider's awareness, as the server relays it. */
  const remote = (clientId: number, state: unknown) =>
    emit(() => {
      const awareness = live().awareness
      // A remote update arrives through the awareness protocol; setting meta + states is what applying one does.
      awareness.meta.set(clientId, { clock: (awareness.meta.get(clientId)?.clock ?? 0) + 1, lastUpdated: Date.now() })
      if (state === null) awareness.states.delete(clientId)
      else awareness.states.set(clientId, state as Record<string, unknown>)
      awareness.emit('change', [{ added: [clientId], updated: [], removed: [] }, 'test'])
    })

  it('batches outgoing messages, so holding a key down cannot trip the server’s flood limit', async () => {
    await openAs('owner')

    expect(live().config.flushDelay).toBe(100)
  })

  it('shows the person themselves, and everyone else in the colour their cursor uses', async () => {
    await openAs('owner')
    remote(101, somebody('p-ada', 'Ada Lovelace', '#b91c1c'))
    remote(102, somebody('p-bob', 'Bob', '#1d4ed8'))

    const items = within(peopleList()).getAllByRole('listitem')
    expect(items.map((item) => item.textContent)).toEqual(['YouYou', 'ALAda Lovelace', 'BBob'])
    expect(items[1]).toHaveStyle({ backgroundColor: '#b91c1c' })
  })

  it('lists one person once even when they have two tabs open', async () => {
    await openAs('owner')
    remote(101, somebody('p-ada', 'Ada'))
    remote(102, somebody('p-ada', 'Ada'))

    expect(within(peopleList()).getAllByRole('listitem')).toHaveLength(2) // You + Ada
  })

  it('removes a person when they leave', async () => {
    await openAs('owner')
    remote(101, somebody('p-ada', 'Ada'))
    expect(within(peopleList()).getByText('Ada')).toBeInTheDocument()

    remote(101, null)

    expect(within(peopleList()).queryByText('Ada')).not.toBeInTheDocument()
  })

  it('shows this tab in the colour the server gave it, once the server says', async () => {
    await openAs('owner')
    const you = () => within(peopleList()).getAllByRole('listitem')[0] as HTMLElement
    expect(you()).not.toHaveStyle({ backgroundColor: '#be185d' })

    emit(() => live().emit('stateless', { payload: JSON.stringify({ type: 'presence.self', id: 'p-me', name: 'Alice', color: '#be185d' }) }))

    expect(you()).toHaveStyle({ backgroundColor: '#be185d' })
    expect(within(peopleList()).getByText('You (Alice)')).toBeInTheDocument()
  })

  it('does not show this person’s own other tab as a second person', async () => {
    await openAs('owner')
    emit(() => live().emit('stateless', { payload: JSON.stringify({ type: 'presence.self', id: 'p-me', name: 'Alice', color: '#be185d' }) }))
    remote(103, somebody('p-me', 'Alice', '#be185d'))

    expect(within(peopleList()).getAllByRole('listitem')).toHaveLength(1)
  })

  it('collapses a crowd into a count instead of overflowing the header', async () => {
    await openAs('owner')
    for (let n = 0; n < 8; n += 1) remote(200 + n, somebody(`p-${n}`, `Person ${n}`))

    const items = within(peopleList()).getAllByRole('listitem')
    expect(items).toHaveLength(7) // You, five people, "+3"
    expect(items[6]).toHaveTextContent('+3')
  })

  it('ignores a presence update that is not valid, rather than showing it', async () => {
    await openAs('owner')
    remote(101, somebody('p-evil', 'Eve', 'red; position: fixed'))
    remote(102, { cursor: null })
    remote(103, somebody('p-ok', 'Ok'))

    expect(within(peopleList()).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['YouYou', 'OOk'])
  })

  it('is shown to read-only viewers too', async () => {
    await openAs('viewer', 'readonly')

    expect(peopleList()).toBeInTheDocument()
  })

  it('is gone with the document once access is lost', async () => {
    await openAs('viewer', 'readonly')
    emit(() => live().config.onAuthenticationFailed({ reason: 'Forbidden' }))

    await screen.findByRole('heading', { name: /do not have access/i })
    expect(screen.queryByRole('list', { name: 'People in this document' })).not.toBeInTheDocument()
  })
})

describe('working without a connection', () => {
  const databaseNames = async () => (await indexedDB.databases()).map((database) => database.name)

  /** A document someone has used before: saved on this device (with `text`), and its title and role remembered. */
  async function seedDevice(user = OWNER, text = 'Draft from last time', documentId = DOC) {
    const ydoc = new Y.Doc()
    const paragraph = new Y.XmlElement('paragraph')
    paragraph.insert(0, [new Y.XmlText(text)])
    ydoc.getXmlFragment(COLLAB_FIELD).insert(0, [paragraph])
    const persistence = new IndexeddbPersistence(localDatabaseName(user.id, documentId), ydoc)
    await persistence.whenSynced
    await persistence.destroy()
    noteLocalCopy(user.id, documentId)
    cacheMe(user)
    cacheDocument(user.id, {
      id: documentId,
      title: 'Saved plan',
      role: 'editor',
      link_access: 'none',
      owner_name: 'Olive Owner',
      created_at: '2026-01-02T03:04:05Z',
      updated_at: '2026-01-02T03:04:05Z',
    })
  }

  // ---- remembering what was opened -------------------------------------------------------------

  it('remembers who is signed in, and each document’s title and role, as they are opened', async () => {
    await openAs('editor', 'read-write')

    expect(readCachedMe()).toEqual(OWNER)
    expect(readCachedDocument(OWNER.id, DOC)).toMatchObject({ id: DOC, title: 'Plan', role: 'editor' })
  })

  it('saves the document on the device as it is edited, for signed-in people', async () => {
    await openAs('editor', 'read-write')

    await waitFor(async () => expect(await databaseNames()).toContain(localDatabaseName(OWNER.id, DOC)))
  })

  it('keeps nothing on the device for a visitor who is not signed in (there is no account to erase it with)', async () => {
    api.user = null
    api.addDocument({ id: DOC, title: 'Shared by link', role: 'viewer', link_access: 'view' })
    renderApp(`/d/${DOC}`)
    await waitFor(() => expect(fake.instances).toHaveLength(1))
    emit(() => {
      live().config.onStatus({ status: 'connected' })
      live().config.onAuthenticated({ scope: 'readonly' })
      live().config.onSynced({ state: true })
    })
    await screen.findByRole('textbox', { name: 'Document' })
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(await databaseNames()).toEqual([])
    expect(readCachedMe()).toBeNull()
    expect(listCachedDocuments(OWNER.id)).toEqual([])
  })

  // ---- opening with no connection --------------------------------------------------------------

  it('opens a document used before, straight from the device, with the network down', async () => {
    await seedDevice()
    api.offline = true
    renderApp(`/d/${DOC}`)

    expect(await screen.findByText('Draft from last time')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Document' })).toBeInTheDocument()
    expect(await screen.findByText(/copy saved on this device/i)).toBeInTheDocument() // and says it is the saved copy
    expect(screen.getByDisplayValue('Saved plan')).toBeInTheDocument() // the remembered title, editable: the remembered role is editor
  })

  it('also opens it when the web server is up but the API behind it is down (502)', async () => {
    await seedDevice()
    api.proxyDown = true
    renderApp(`/d/${DOC}`)

    expect(await screen.findByText('Draft from last time')).toBeInTheDocument()
  })

  it('says offline changes are saved on this device, and that nothing is "synced" yet', async () => {
    await seedDevice()
    api.offline = true
    renderApp(`/d/${DOC}`)
    await screen.findByText('Draft from last time')
    emit(() => live().config.onStatus({ status: 'disconnected' }))

    expect(await screen.findByText(/Offline\. Your changes are saved on this device/)).toBeInTheDocument()
    expect(screen.queryByText('All changes synced')).not.toBeInTheDocument()
  })

  it('does not open a document that was never saved on the device: that needs the connection', async () => {
    cacheMe(OWNER) // known person, but this document was never opened here
    api.offline = true
    renderApp(`/d/${DOC}`)

    expect(await screen.findByRole('heading', { name: /could not open this document right now/i })).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Document' })).not.toBeInTheDocument()
  })

  it('does not open anything for someone who has never signed in on this device', async () => {
    api.offline = true
    renderApp(`/d/${DOC}`)

    expect(await screen.findByRole('heading', { name: /could not open this document right now/i })).toBeInTheDocument()
  })

  it('refreshes the title and role from the server when the connection comes back', async () => {
    await seedDevice()
    api.offline = true
    api.addDocument({ id: DOC, title: 'Renamed on the server', role: 'editor' })
    renderApp(`/d/${DOC}`)
    await screen.findByText('Draft from last time')

    api.offline = false
    window.dispatchEvent(new Event('online'))

    await waitFor(() => expect(screen.queryByText(/copy saved on this device/i)).not.toBeInTheDocument())
    expect(readCachedDocument(OWNER.id, DOC)?.title).toBe('Renamed on the server')
  })

  // ---- the server's definite answers are never papered over by the saved copy ------------------

  it.each([
    [403, 'no_access', /do not have access/i],
    [404, 'not_found', /this document does not exist/i],
  ])('a definite %i is not replaced by the saved copy, and the saved copy is erased', async (status, code, heading) => {
    await seedDevice()
    api.once(`GET /api/documents/${DOC}`, apiError(status, code, 'No.'))
    api.user = OWNER
    renderApp(`/d/${DOC}`)

    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument()
    expect(screen.queryByText('Draft from last time')).not.toBeInTheDocument()
    await waitFor(async () => expect(await databaseNames()).toEqual([]))
    expect(readCachedDocument(OWNER.id, DOC)).toBeNull()
  })

  it('a 401 (not signed in) is not replaced by the saved copy, but the saved copy is KEPT for when they sign in again', async () => {
    await seedDevice()
    api.user = null
    api.addDocument({ id: DOC, role: 'editor' })
    api.once(`GET /api/documents/${DOC}`, apiError(401, 'login_required', 'Sign in.'))
    renderApp(`/d/${DOC}`)

    expect(await screen.findByRole('heading', { name: /sign in to open this document/i })).toBeInTheDocument()
    expect(screen.queryByText('Draft from last time')).not.toBeInTheDocument()
    expect(await databaseNames()).toEqual([localDatabaseName(OWNER.id, DOC)])
  })

  it('erases the saved copy when the sync service later refuses the connection for good', async () => {
    await seedDevice()
    api.user = OWNER
    api.addDocument({ id: DOC, title: 'Saved plan', role: 'editor' })
    renderApp(`/d/${DOC}`)
    await waitFor(() => expect(fake.instances).toHaveLength(1))
    await screen.findByText('Draft from last time')

    emit(() => live().config.onAuthenticationFailed({ reason: 'Forbidden' }))

    await screen.findByRole('heading', { name: /do not have access/i })
    await waitFor(async () => expect(await databaseNames()).toEqual([]))
  })

  // ---- the dashboard ---------------------------------------------------------------------------

  it('lists the documents saved on the device when the server cannot be reached, and cannot create or delete', async () => {
    await seedDevice()
    api.offline = true
    renderApp('/')

    expect(await screen.findByRole('link', { name: 'Saved plan' })).toBeInTheDocument()
    expect(screen.getByText(/these are the documents saved on this device/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'New document' })).toBeDisabled()
  })

  it('says so when nothing is saved on the device yet', async () => {
    cacheMe(OWNER)
    api.offline = true
    renderApp('/')

    expect(await screen.findByText(/Nothing is saved on this device yet/)).toBeInTheDocument()
  })

  // ---- signing out and in ----------------------------------------------------------------------

  it('signing out erases everything saved on the device', async () => {
    const user = userEvent.setup()
    await seedDevice()
    api.user = OWNER
    renderApp('/')
    await user.click(await screen.findByRole('button', { name: 'Sign out' }))

    await screen.findByRole('heading', { name: 'Sign in' }) // wherever exactly: /login or /login?next=%2F
    expect(await databaseNames()).toEqual([])
    expect(readCachedMe()).toBeNull()
    expect(listCachedDocuments(OWNER.id)).toEqual([])
    expect(Object.keys(window.localStorage).filter((key) => key.startsWith('collab:'))).toEqual([])
  })

  it('signing out erases the device even when the server cannot be reached, and says it could not end the session', async () => {
    const user = userEvent.setup()
    await seedDevice()
    api.user = OWNER
    renderApp('/')
    const signOut = await screen.findByRole('button', { name: 'Sign out' })
    api.offline = true // from here on the API cannot be reached

    await user.click(signOut)

    expect(await screen.findByText(/Could not sign out/)).toBeInTheDocument()
    expect(await databaseNames()).toEqual([]) // the device was cleaned first, whatever the network did
    expect(readCachedMe()).toBeNull()
    expect(path()).toBe('/') // still here: the server session was not ended, and the page says so
  })

  it('asks before signing out while offline, because unsynced changes would be erased', async () => {
    const user = userEvent.setup()
    await seedDevice()
    api.user = OWNER
    renderApp('/')
    const signOut = await screen.findByRole('button', { name: 'Sign out' })
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)

    await user.click(signOut)

    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/not synced yet|have not synced/))
    expect(await databaseNames()).toEqual([localDatabaseName(OWNER.id, DOC)]) // declined: nothing erased
    expect(api.callsTo('POST', '/api/auth/logout')).toHaveLength(0)
  })

  it('signing in as a different person erases what the previous person left on the device', async () => {
    const user = userEvent.setup()
    await seedDevice(OWNER)
    api.user = null
    renderApp('/login')
    await user.type(await screen.findByLabelText('Email'), FRIEND.email)
    await user.type(screen.getByLabelText('Password'), 'correct horse battery')
    await user.click(screen.getByRole('button', { name: 'Sign in' }))

    await waitFor(async () => expect(await databaseNames()).toEqual([]))
    expect(readCachedDocument(OWNER.id, DOC)).toBeNull()
    expect(readCachedMe()).toEqual(FRIEND)
  })

  it('an explicit "nobody is signed in" from the server forgets who it was, but keeps the saved copies', async () => {
    await seedDevice()
    api.user = null
    renderApp('/')

    await screen.findByRole('heading', { name: 'Sign in' })
    expect(readCachedMe()).toBeNull()
    expect(await databaseNames()).toEqual([localDatabaseName(OWNER.id, DOC)]) // an expired session must not destroy unsynced edits
  })

  // ---- demoted while offline -------------------------------------------------------------------

  it('tells someone who was demoted while offline that changes made on this device were not accepted', async () => {
    const user = userEvent.setup()
    const reload = vi.fn()
    vi.stubGlobal('location', { href: 'http://localhost/', reload })
    await seedDevice()
    api.addDocument({ id: DOC, title: 'Saved plan', role: 'viewer' })
    api.user = OWNER
    renderApp(`/d/${DOC}`)
    await waitFor(() => expect(fake.instances).toHaveLength(1))
    await screen.findByText('Draft from last time')
    emit(() => {
      live().config.onStatus({ status: 'connected' })
      live().config.onAuthenticated({ scope: 'readonly' })
      live().config.onSynced({ state: true })
      live().config.onUnsyncedChanges({ number: 1 }) // what the provider reports when the server refuses edits
    })

    const banner = await screen.findByText(/could not be saved, because you can no longer edit/i)
    await user.click(within(banner.closest('p')!).getByRole('button', { name: /discard them and reload/i }))

    await waitFor(() => expect(reload).toHaveBeenCalled())
    expect(await databaseNames()).toEqual([])
  })

  it('does not show that warning to an editor whose changes are being accepted', async () => {
    await seedDevice()
    api.user = OWNER
    api.addDocument({ id: DOC, title: 'Saved plan', role: 'editor' })
    renderApp(`/d/${DOC}`)
    await waitFor(() => expect(fake.instances).toHaveLength(1))
    await screen.findByText('Draft from last time')
    emit(() => {
      live().config.onAuthenticated({ scope: 'read-write' })
      live().config.onSynced({ state: true })
      live().config.onUnsyncedChanges({ number: 1 })
    })

    expect(screen.queryByText(/could not be saved, because you can no longer edit/i)).not.toBeInTheDocument()
  })
})
