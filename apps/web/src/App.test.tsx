import { COLLAB_FIELD } from '@collab/editor-schema'
import type { Editor } from '@tiptap/core'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
import { MemoryRouter, useLocation } from 'react-router'
import { IndexeddbPersistence } from 'y-indexeddb'
import type { Awareness } from 'y-protocols/awareness'
import * as Y from 'yjs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import App from './App.tsx'
import { SYNC_URL } from './config.ts'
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
  /** Everything the page sent as a stateless message, in order. */
  sent: string[]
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
      sent: string[] = []
      private listeners = new Map<string, Set<(payload: unknown) => void>>()
      constructor(config: FakeProviderConfig) {
        this.config = config
        this.awareness = new RealAwareness(config.document)
        fake.instances.push(this)
      }
      sendStateless(payload: string) {
        this.sent.push(payload)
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
    // The document id is the URL path: it is what the router uses to send everyone editing this document to one node.
    expect(live().config.url).toBe(`${SYNC_URL.replace(/\/+$/, '')}/${DOC}`)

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

// ---- version history and export -----------------------------------------------------------------

type Sent = { type: string; id: string } & Record<string, unknown>
const sentRequests = (type?: string): Sent[] =>
  live()
    .sent.map((payload) => JSON.parse(payload) as Sent)
    .filter((message) => type === undefined || message.type === type)
/** The server says something to this page, as a stateless message. */
const serverSays = (message: unknown) => emit(() => live().emit('stateless', { payload: JSON.stringify(message) }))
/** The server answers the most recent request of `type`. */
function answerLatest(type: string, op: string, data: unknown) {
  const request = sentRequests(type).at(-1)
  if (!request) throw new Error(`the page never sent ${type}`)
  serverSays({ type: 'versions.ok', id: request.id, op, data })
}
function failLatest(type: string, code: string, message: string) {
  const request = sentRequests(type).at(-1)
  if (!request) throw new Error(`the page never sent ${type}`)
  serverSays({ type: 'versions.error', id: request.id, code, message })
}

const NAMED = {
  id: '11111111-1111-4111-8111-111111111111',
  kind: 'named',
  label: 'Sent to the client',
  capturedAt: '2026-12-03T10:20:30.000Z',
  author: 'Olive Owner',
  bytes: 100,
}
const AUTO = {
  id: '22222222-2222-4222-8222-222222222222',
  kind: 'auto',
  label: null,
  capturedAt: '2026-12-03T09:00:00.000Z',
  author: null,
  bytes: 80,
}
const OLD_CONTENT = {
  type: 'doc',
  content: [{ type: 'paragraph', attrs: { textAlign: null }, content: [{ type: 'text', text: 'The old words' }] }],
}

/** Open a document, open the History panel, and have the server answer the first list. */
async function openHistory(role: 'owner' | 'editor' = 'owner', versions: unknown[] = [NAMED, AUTO]) {
  const user = userEvent.setup()
  await openAs(role, 'read-write')
  await user.click(screen.getByRole('button', { name: 'History' }))
  await waitFor(() => expect(sentRequests('versions.list')).toHaveLength(1))
  answerLatest('versions.list', 'list', { versions })
  const panel = await screen.findByRole('complementary', { name: 'Version history' })
  await waitFor(() => expect(within(panel).queryByText('Loading versions…')).not.toBeInTheDocument())
  return { user, panel }
}

/** Open the first version in the list as a preview, and have the server send its content. */
async function previewNamed(user: ReturnType<typeof userEvent.setup>, panel: HTMLElement) {
  await user.click(within(panel).getByRole('button', { name: /^Sent to the client/ }))
  await waitFor(() => expect(sentRequests('versions.get')).toHaveLength(1))
  expect(sentRequests('versions.get')[0]).toMatchObject({ versionId: NAMED.id })
  answerLatest('versions.get', 'get', { version: NAMED, content: OLD_CONTENT })
  await screen.findByText('The old words')
}

describe('version history', () => {
  it.each([
    ['owner', 'read-write'],
    ['editor', 'read-write'],
  ] as const)('is offered to %s', async (role, scope) => {
    await openAs(role, scope)
    expect(screen.getByRole('button', { name: 'History' })).toBeInTheDocument()
  })

  it.each([
    ['commenter', 'readonly'],
    ['viewer', 'readonly'],
  ] as const)('is not offered to a %s, and nothing is ever asked of the server on their behalf', async (role, scope) => {
    await openAs(role, scope)

    expect(screen.queryByRole('button', { name: 'History' })).not.toBeInTheDocument()
    expect(live().sent).toEqual([])
  })

  it('asks for the list only when the panel is opened, then shows what the server says', async () => {
    const user = userEvent.setup()
    await openAs('owner', 'read-write')
    expect(sentRequests('versions.list')).toHaveLength(0)

    await user.click(screen.getByRole('button', { name: 'History' }))

    await waitFor(() => expect(sentRequests('versions.list')).toHaveLength(1))
    expect(screen.getByText('Loading versions…')).toBeInTheDocument()
  })

  it('shows each version with its name, when it was made and who made it', async () => {
    const { panel } = await openHistory()

    const named = within(panel).getByRole('button', { name: /^Sent to the client/ })
    expect(named).toHaveTextContent('Olive Owner')
    expect(within(panel).getByRole('button', { name: /^Automatic version/ })).toBeInTheDocument()
    expect(within(panel).getAllByRole('listitem')).toHaveLength(2)
  })

  it('explains an empty history', async () => {
    const { panel } = await openHistory('owner', [])
    expect(within(panel).getByText(/No versions yet/)).toBeInTheDocument()
  })

  it('shows what went wrong, and tries again on request', async () => {
    const user = userEvent.setup()
    await openAs('owner', 'read-write')
    await user.click(screen.getByRole('button', { name: 'History' }))
    await waitFor(() => expect(sentRequests('versions.list')).toHaveLength(1))

    failLatest('versions.list', 'unavailable', 'Version history is unavailable right now. Try again shortly.')
    expect(await screen.findByText(/unavailable right now/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(sentRequests('versions.list')).toHaveLength(2))
    answerLatest('versions.list', 'list', { versions: [NAMED] })
    expect(await screen.findByRole('button', { name: /^Sent to the client/ })).toBeInTheDocument()
    expect(screen.queryByText(/unavailable right now/)).not.toBeInTheDocument()
  })

  it('reloads the list when someone else changes the history', async () => {
    await openHistory()

    serverSays({ type: 'versions.changed' })
    serverSays({ type: 'versions.changed' }) // a burst is one request, not two

    await waitFor(() => expect(sentRequests('versions.list')).toHaveLength(2))
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(sentRequests('versions.list')).toHaveLength(2)
  })

  it('says history needs a connection while offline, and loads again when the connection returns', async () => {
    const { panel } = await openHistory()

    emit(() => live().config.onStatus({ status: 'disconnected' }))

    expect(await within(panel).findByText(/History needs a connection\. It will load/)).toBeInTheDocument()
    expect(within(panel).getByLabelText('Name this version')).toBeDisabled()
    expect(within(panel).getByRole('button', { name: 'Save version' })).toBeDisabled()

    emit(() => live().config.onStatus({ status: 'connected' }))
    await waitFor(() => expect(sentRequests('versions.list')).toHaveLength(2))
  })

  it('stops offering history, with nothing left on screen, when the server makes this person read-only', async () => {
    await openHistory()

    emit(() => live().config.onAuthenticated({ scope: 'readonly' }))

    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Version history' })).not.toBeInTheDocument())
    expect(screen.queryByRole('button', { name: 'History' })).not.toBeInTheDocument()
  })

  it('closes the panel', async () => {
    const { user, panel } = await openHistory()
    await user.click(within(panel).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('complementary', { name: 'Version history' })).not.toBeInTheDocument()
  })
})

describe('saving a named version', () => {
  it('sends the name, shows it was saved, and reloads the list', async () => {
    const { user, panel } = await openHistory()

    await user.type(within(panel).getByLabelText('Name this version'), 'Release candidate')
    await user.click(within(panel).getByRole('button', { name: 'Save version' }))

    await waitFor(() => expect(sentRequests('versions.create')).toHaveLength(1))
    expect(sentRequests('versions.create')[0]).toMatchObject({ label: 'Release candidate' })
    expect(within(panel).getByRole('button', { name: 'Saving…' })).toBeDisabled()

    answerLatest('versions.create', 'create', { version: { ...NAMED, id: '33333333-3333-4333-8333-333333333333', label: 'Release candidate' } })
    expect(await within(panel).findByText(/Saved “Release candidate”/)).toBeInTheDocument()
    expect(within(panel).getByLabelText('Name this version')).toHaveValue('')
    await waitFor(() => expect(sentRequests('versions.list')).toHaveLength(2))
  })

  it('does not offer saving until there is a name', async () => {
    const { user, panel } = await openHistory()
    const save = within(panel).getByRole('button', { name: 'Save version' })

    expect(save).toBeDisabled()
    await user.type(within(panel).getByLabelText('Name this version'), '   ')
    expect(save).toBeDisabled()
    await user.type(within(panel).getByLabelText('Name this version'), 'x')
    expect(save).toBeEnabled()
  })

  it('waits for the latest edits to reach the server, so the version is not missing them', async () => {
    const { user, panel } = await openHistory()
    await user.type(within(panel).getByLabelText('Name this version'), 'Draft')

    emit(() => live().config.onUnsyncedChanges({ number: 2 }))

    expect(within(panel).getByRole('button', { name: 'Save version' })).toBeDisabled()
    expect(within(panel).getByText(/Waiting for your latest changes to sync/)).toBeInTheDocument()

    emit(() => live().config.onUnsyncedChanges({ number: 0 }))
    expect(within(panel).getByRole('button', { name: 'Save version' })).toBeEnabled()
  })

  it('shows the server’s reason when it refuses, and keeps the name so nothing has to be retyped', async () => {
    const { user, panel } = await openHistory()
    await user.type(within(panel).getByLabelText('Name this version'), 'One too many')
    await user.click(within(panel).getByRole('button', { name: 'Save version' }))
    await waitFor(() => expect(sentRequests('versions.create')).toHaveLength(1))

    failLatest('versions.create', 'limit-reached', 'This document has reached its limit of named versions. Delete one first.')

    expect(await within(panel).findByRole('alert')).toHaveTextContent(/limit of named versions/)
    expect(within(panel).getByLabelText('Name this version')).toHaveValue('One too many')
    expect(within(panel).getByRole('button', { name: 'Save version' })).toBeEnabled()
  })
})

describe('looking at a past version', () => {
  it('shows it in place of the document, clearly marked, without touching the live document', async () => {
    const { user, panel } = await openHistory()
    const ydoc = live().config.document
    const before = Y.encodeStateAsUpdate(ydoc)

    await previewNamed(user, panel)

    expect(screen.getByText(/You are looking at a past version, not the current document/)).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Document' })).not.toBeInTheDocument() // the live editor is out of the way
    expect(Y.encodeStateAsUpdate(ydoc)).toEqual(before) // and nothing changed in it
    expect(within(panel).getByRole('button', { name: /^Sent to the client/ })).toHaveAttribute('aria-current', 'true')
  })

  it('goes back to the document', async () => {
    const { user, panel } = await openHistory()
    await previewNamed(user, panel)

    await user.click(screen.getByRole('button', { name: 'Back to the document' }))

    expect(screen.queryByText(/You are looking at a past version/)).not.toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Document' })).toBeInTheDocument()
  })

  it('says so when the version cannot be read, and offers another try', async () => {
    const { user, panel } = await openHistory()
    await user.click(within(panel).getByRole('button', { name: /^Sent to the client/ }))
    await waitFor(() => expect(sentRequests('versions.get')).toHaveLength(1))

    failLatest('versions.get', 'corrupt', 'That version cannot be read.')

    expect(await screen.findByText('That version cannot be read.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Restore this version' })).toBeDisabled() // nothing to restore from
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(sentRequests('versions.get')).toHaveLength(2))
  })

  it('opens a version already seen without asking again', async () => {
    const { user, panel } = await openHistory()
    await previewNamed(user, panel)
    await user.click(screen.getByRole('button', { name: 'Back to the document' }))

    await user.click(within(panel).getByRole('button', { name: /^Sent to the client/ }))

    expect(await screen.findByText('The old words')).toBeInTheDocument()
    expect(sentRequests('versions.get')).toHaveLength(1)
  })

  it('shows content this app cannot display as a warning, never as a broken page', async () => {
    const { user, panel } = await openHistory()
    await user.click(within(panel).getByRole('button', { name: /^Sent to the client/ }))
    await waitFor(() => expect(sentRequests('versions.get')).toHaveLength(1))

    answerLatest('versions.get', 'get', {
      version: NAMED,
      content: { type: 'doc', content: [{ type: 'hologram', content: [{ type: 'text', text: 'from the future' }] }] },
    })

    expect(await screen.findByText(/contains content this version of the app cannot display/)).toBeInTheDocument()
  })
})

describe('restoring a version', () => {
  it('asks first, then restores, returns to the document and reloads the list', async () => {
    const { user, panel } = await openHistory()
    await previewNamed(user, panel)

    await user.click(screen.getByRole('button', { name: 'Restore this version' }))
    expect(screen.getByText(/Replace everyone’s current text with this version/)).toBeInTheDocument()
    expect(sentRequests('versions.restore')).toHaveLength(0) // not yet: that was only the question

    await user.click(screen.getByRole('button', { name: 'Yes, restore' }))
    await waitFor(() => expect(sentRequests('versions.restore')).toHaveLength(1))
    expect(sentRequests('versions.restore')[0]).toMatchObject({ versionId: NAMED.id })
    expect(screen.getByRole('button', { name: 'Restoring…' })).toBeDisabled()

    answerLatest('versions.restore', 'restore', { restored: NAMED, safety: null })

    await waitFor(() => expect(screen.queryByText(/You are looking at a past version/)).not.toBeInTheDocument())
    expect(screen.getByRole('textbox', { name: 'Document' })).toBeInTheDocument()
    await waitFor(() => expect(sentRequests('versions.list')).toHaveLength(2))
  })

  it('does nothing if the person changes their mind', async () => {
    const { user, panel } = await openHistory()
    await previewNamed(user, panel)
    await user.click(screen.getByRole('button', { name: 'Restore this version' }))

    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(screen.getByRole('button', { name: 'Restore this version' })).toBeInTheDocument()
    expect(sentRequests('versions.restore')).toHaveLength(0)
  })

  it('stays on the preview and says why when the restore fails', async () => {
    const { user, panel } = await openHistory()
    await previewNamed(user, panel)
    await user.click(screen.getByRole('button', { name: 'Restore this version' }))
    await user.click(screen.getByRole('button', { name: 'Yes, restore' }))
    await waitFor(() => expect(sentRequests('versions.restore')).toHaveLength(1))

    failLatest('versions.restore', 'busy', 'The document is busy. Try again in a moment.')

    expect(await screen.findByText('The document is busy. Try again in a moment.')).toBeInTheDocument()
    expect(screen.getByText(/You are looking at a past version/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Restore this version' })).toBeEnabled() // and it can be tried again
  })

  it('cannot be confirmed once the connection is gone', async () => {
    const { user, panel } = await openHistory()
    await previewNamed(user, panel)
    await user.click(screen.getByRole('button', { name: 'Restore this version' }))

    emit(() => live().config.onStatus({ status: 'disconnected' }))

    expect(screen.getByRole('button', { name: 'Yes, restore' })).toBeDisabled()
  })

  it('tells EVERYONE, a viewer included, that the text was restored, and by whom', async () => {
    const user = userEvent.setup()
    await openAs('viewer', 'readonly')

    serverSays({ type: 'document.restored', by: 'Fran Friend', capturedAt: '2026-12-03T10:20:30.000Z' })

    const banner = await screen.findByText(/Fran Friend restored the document to the version from/)
    await user.click(within(banner.closest('p')!).getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByText(/Fran Friend restored the document/)).not.toBeInTheDocument()
  })

  it('never shows a restore announcement that does not look like one', async () => {
    await openAs('viewer', 'readonly')

    serverSays({ type: 'document.restored', by: 5, capturedAt: 'later' })
    serverSays({ type: 'document.restored' })

    expect(screen.queryByText(/restored the document/)).not.toBeInTheDocument()
  })
})

describe('deleting a version', () => {
  it('is offered to the owner only', async () => {
    await openHistory('editor')
    expect(screen.queryByRole('button', { name: /^Delete / })).not.toBeInTheDocument()
  })

  it('asks first, then deletes and reloads the list', async () => {
    const { user, panel } = await openHistory('owner')

    await user.click(within(panel).getByRole('button', { name: 'Delete Sent to the client' }))
    expect(sentRequests('versions.delete')).toHaveLength(0)
    await user.click(within(panel).getByRole('button', { name: 'Delete for good' }))

    await waitFor(() => expect(sentRequests('versions.delete')).toHaveLength(1))
    expect(sentRequests('versions.delete')[0]).toMatchObject({ versionId: NAMED.id })
    answerLatest('versions.delete', 'delete', { id: NAMED.id })
    await waitFor(() => expect(sentRequests('versions.list')).toHaveLength(2))
    answerLatest('versions.list', 'list', { versions: [AUTO] })
    await waitFor(() => expect(within(panel).queryByRole('button', { name: /^Sent to the client/ })).not.toBeInTheDocument())
  })

  it('keeps the version if the person says "Keep"', async () => {
    const { user, panel } = await openHistory('owner')
    await user.click(within(panel).getByRole('button', { name: 'Delete Sent to the client' }))

    await user.click(within(panel).getByRole('button', { name: 'Keep' }))

    expect(within(panel).getByRole('button', { name: 'Delete Sent to the client' })).toBeInTheDocument()
    expect(sentRequests('versions.delete')).toHaveLength(0)
  })

  it('closes the preview of a version that has just been deleted', async () => {
    const { user, panel } = await openHistory('owner')
    await previewNamed(user, panel)

    await user.click(within(panel).getByRole('button', { name: 'Delete Sent to the client' }))
    await user.click(within(panel).getByRole('button', { name: 'Delete for good' }))
    await waitFor(() => expect(sentRequests('versions.delete')).toHaveLength(1))
    answerLatest('versions.delete', 'delete', { id: NAMED.id })

    await waitFor(() => expect(screen.queryByText(/You are looking at a past version/)).not.toBeInTheDocument())
  })

  it('shows the reason if the server refuses', async () => {
    const { user, panel } = await openHistory('owner')
    await user.click(within(panel).getByRole('button', { name: 'Delete Sent to the client' }))
    await user.click(within(panel).getByRole('button', { name: 'Delete for good' }))
    await waitFor(() => expect(sentRequests('versions.delete')).toHaveLength(1))

    failLatest('versions.delete', 'forbidden', 'You do not have permission to do that.')

    expect(await within(panel).findByText('You do not have permission to do that.')).toBeInTheDocument()
    expect(within(panel).getByRole('button', { name: /^Sent to the client/ })).toBeInTheDocument()
  })
})

describe('exporting', () => {
  const downloads: Array<{ filename: string; blob: Blob }> = []
  let print: ReturnType<typeof vi.fn>

  beforeEach(() => {
    downloads.length = 0
    const urls = new Map<string, Blob>()
    Object.assign(URL, {
      createObjectURL: (blob: Blob) => {
        const url = `blob:test/${urls.size + 1}`
        urls.set(url, blob)
        return url
      },
      revokeObjectURL: () => undefined,
    })
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click(this: HTMLAnchorElement) {
      const blob = urls.get(this.href)
      if (blob) downloads.push({ filename: this.download, blob })
    })
    print = vi.fn()
    vi.spyOn(window, 'print').mockImplementation(print as () => void)
  })
  afterEach(() => {
    Reflect.deleteProperty(URL, 'createObjectURL')
    Reflect.deleteProperty(URL, 'revokeObjectURL')
  })

  /** Put a heading and a formatted paragraph into the live document, as if someone had typed them. */
  function write() {
    const ydoc = live().config.document
    act(() => {
      const heading = new Y.XmlElement('heading')
      heading.setAttribute('level', 2 as unknown as string) // the editor's binding stores the level as a number
      heading.insert(0, [new Y.XmlText('Quarterly plan')])
      const paragraph = new Y.XmlElement('paragraph')
      const bold = new Y.XmlText()
      bold.insert(0, 'bold words', { bold: {} })
      paragraph.insert(0, [new Y.XmlText('Some '), bold])
      ydoc.getXmlFragment(COLLAB_FIELD).insert(0, [heading, paragraph])
    })
  }

  it('downloads what is on screen as Markdown, named after the document', async () => {
    const user = userEvent.setup()
    await openAs('editor', 'read-write')
    write()
    await screen.findByText('Quarterly plan')

    await user.click(screen.getByRole('button', { name: 'Export' }))
    await user.click(screen.getByRole('button', { name: /Markdown/ }))

    expect(downloads).toHaveLength(1)
    expect(downloads[0]?.filename).toBe('Plan.md')
    expect(await downloads[0]?.blob.text()).toBe('## Quarterly plan\n\nSome **bold words**\n')
    expect(await screen.findByText('Downloaded Plan.md')).toBeInTheDocument()
  })

  it('downloads a complete web page, and plain text', async () => {
    const user = userEvent.setup()
    await openAs('editor', 'read-write')
    write()
    await screen.findByText('Quarterly plan')

    await user.click(screen.getByRole('button', { name: 'Export' }))
    await user.click(screen.getByRole('button', { name: /Web page/ }))
    await user.click(screen.getByRole('button', { name: 'Export' }))
    await user.click(screen.getByRole('button', { name: /Plain text/ }))

    expect(downloads.map((d) => d.filename)).toEqual(['Plan.html', 'Plan.txt'])
    const html = await downloads[0]?.blob.text()
    expect(html).toContain('<h2>Quarterly plan</h2>')
    expect(html).toContain("default-src 'none'")
    expect(await downloads[1]?.blob.text()).toBe('Quarterly plan\n\nSome bold words\n')
  })

  it('opens the print dialog for PDF', async () => {
    const user = userEvent.setup()
    await openAs('editor', 'read-write')

    await user.click(screen.getByRole('button', { name: 'Export' }))
    await user.click(screen.getByRole('button', { name: /PDF/ }))

    expect(print).toHaveBeenCalledTimes(1)
    expect(downloads).toEqual([])
  })

  it('is available to people who can only read, because reading a document includes taking a copy', async () => {
    await openAs('viewer', 'readonly')
    expect(screen.getByRole('button', { name: 'Export' })).toBeInTheDocument()
  })

  it('closes with Escape, and with a click elsewhere, and never exports by itself', async () => {
    const user = userEvent.setup()
    await openAs('editor', 'read-write')

    await user.click(screen.getByRole('button', { name: 'Export' }))
    expect(screen.getByRole('button', { name: /Markdown/ })).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('button', { name: /Markdown/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Export' })).toHaveFocus()

    await user.click(screen.getByRole('button', { name: 'Export' }))
    await user.click(document.body)
    expect(screen.queryByRole('button', { name: /Markdown/ })).not.toBeInTheDocument()
    expect(downloads).toEqual([])
  })

  it('exports a past version instead of the live document, under a name that says which', async () => {
    const user = userEvent.setup()
    const { panel } = await openHistory('owner')
    write() // the live document says something else entirely
    await previewNamed(user, panel)

    const bar = screen.getByText(/You are looking at a past version/).closest('div')!
    await user.click(within(bar).getByRole('button', { name: 'Export' }))
    await user.click(within(bar).getByRole('button', { name: /Markdown/ }))

    expect(downloads).toHaveLength(1)
    expect(downloads[0]?.filename).toBe('Plan (Sent to the client).md')
    expect(await downloads[0]?.blob.text()).toBe('The old words\n')
  })

  it('shows a clear message, and downloads nothing, when a document cannot be exported', async () => {
    const user = userEvent.setup()
    const { panel } = await openHistory('owner')
    await user.click(within(panel).getByRole('button', { name: /^Sent to the client/ }))
    await waitFor(() => expect(sentRequests('versions.get')).toHaveLength(1))
    // Nested deeper than anything is exported: the exporter refuses rather than overflowing the stack.
    let deep: Record<string, unknown> = { type: 'paragraph', content: [{ type: 'text', text: 'deep' }] }
    for (let level = 0; level < 150; level += 1) deep = { type: 'blockquote', content: [deep] }
    answerLatest('versions.get', 'get', { version: NAMED, content: { type: 'doc', content: [deep] } })
    await screen.findByText(/You are looking at a past version/)

    const bar = screen.getByText(/You are looking at a past version/).closest('div')!
    await waitFor(() => expect(within(bar).getByRole('button', { name: 'Export' })).toBeEnabled())
    await user.click(within(bar).getByRole('button', { name: 'Export' }))
    await user.click(within(bar).getByRole('button', { name: /Markdown/ }))

    expect(await within(bar).findByRole('alert')).toHaveTextContent('This document is nested too deeply to export.')
    expect(downloads).toEqual([])
  })
})

describe('comments', () => {
  const TEXT = 'Hello brave new world'
  const pathOf = (input: RequestInfo | URL) => (typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url)
  const scopeOf = (role: 'owner' | 'editor' | 'commenter' | 'viewer') => (role === 'owner' || role === 'editor' ? 'read-write' : 'readonly')
  const editorInstance = () => (editor() as HTMLElement & { editor: Editor }).editor
  const threadRequests = (method: string) => api.callsTo(method, /\/threads/)
  const reloads = () => api.callsTo('GET', `/api/documents/${DOC}/threads`)

  /** Put paragraphs into the shared document, as if the server had sent them. */
  function putText(...texts: string[]) {
    const ydoc = live().config.document
    const paragraphs = texts.map((text) => {
      const paragraph = new Y.XmlElement('paragraph')
      paragraph.insert(0, [new Y.XmlText(text)])
      return paragraph
    })
    act(() => ydoc.getXmlFragment(COLLAB_FIELD).insert(0, paragraphs))
  }

  /** Select `words` the way a person would. */
  function select(words: string) {
    const ed = editorInstance()
    let range: { from: number; to: number } | null = null
    ed.state.doc.descendants((node, pos) => {
      const index = node.isText ? (node.text?.indexOf(words) ?? -1) : -1
      if (range === null && index >= 0) range = { from: pos + index, to: pos + index + words.length }
    })
    if (range === null) throw new Error(`"${words}" is not in the document`)
    act(() => {
      ed.commands.setTextSelection(range as { from: number; to: number })
    })
  }

  const highlighted = () => Array.from(document.querySelectorAll('.comment-highlight')).map((el) => el.textContent)
  const draftWords = () => Array.from(document.querySelectorAll('.comment-draft')).map((el) => el.textContent)

  /** Open a document as `role` with this text in it, and (for people who may) wait for the thread list. */
  async function openWithText(role: 'owner' | 'editor' | 'commenter' | 'viewer', ...texts: string[]) {
    const user = userEvent.setup()
    const view = await openAs(role, scopeOf(role))
    putText(...(texts.length === 0 ? [TEXT] : texts))
    return { user, view }
  }

  async function openPanel(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('button', { name: /^Comments/ }))
    const panel = screen.getByRole('complementary', { name: 'Comments' })
    await waitFor(() => expect(within(panel).queryByText('Loading comments…')).not.toBeInTheDocument())
    return panel
  }

  describe('who gets them', () => {
    it.each(['owner', 'editor', 'commenter'] as const)('are offered to a signed-in %s', async (role) => {
      await openWithText(role)
      expect(await screen.findByRole('button', { name: /^Comments/ })).toBeInTheDocument()
      await waitFor(() => expect(reloads()).toHaveLength(1))
    })

    it('are not offered to a viewer, who asks the server for nothing', async () => {
      await openWithText('viewer')
      await new Promise((resolve) => setTimeout(resolve, 50))

      expect(screen.queryByRole('button', { name: /^Comments/ })).not.toBeInTheDocument()
      expect(threadRequests('GET')).toEqual([])
      expect(live().sent).toEqual([])
    })

    it('are not offered to someone with only a link and no account', async () => {
      api.user = null
      api.addDocument({ id: DOC, title: 'Plan', role: 'editor' })
      renderApp(`/d/${DOC}`)
      await waitFor(() => expect(fake.instances).toHaveLength(1))
      emit(() => {
        live().config.onStatus({ status: 'connected' })
        live().config.onAuthenticated({ scope: 'read-write' })
        live().config.onSynced({ state: true })
      })
      await screen.findByRole('textbox', { name: 'Document' })
      await new Promise((resolve) => setTimeout(resolve, 50))

      expect(screen.queryByRole('button', { name: /^Comments/ })).not.toBeInTheDocument()
      expect(threadRequests('GET')).toEqual([])
    })

    it('stop being offered, with nothing left on screen or in memory, when the server demotes someone to viewer', async () => {
      api.addThread(DOC, { quote: 'brave new', comments: [{ body: 'Is this right?' }] })
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)
      await within(panel).findByText('Is this right?')
      await waitFor(() => expect(highlighted()).toEqual(['brave new']))

      // The owner makes this person a viewer; their next connection carries the new role.
      api.documents.set(DOC, { ...api.documents.get(DOC)!, role: 'viewer' })
      await act(async () => {
        await live().config.token()
      })

      await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Comments' })).not.toBeInTheDocument())
      expect(screen.queryByRole('button', { name: /^Comments/ })).not.toBeInTheDocument()
      expect(highlighted()).toEqual([])
      expect(screen.queryByText('Is this right?')).not.toBeInTheDocument()
    })

    it('forget a half-written comment when access is lost, and do not spring back open if it returns', async () => {
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)
      select('brave new')
      await waitFor(() => expect(within(panel).getByRole('button', { name: 'Comment on selection' })).toBeEnabled())
      await user.click(within(panel).getByRole('button', { name: 'Comment on selection' }))
      await user.type(within(panel).getByRole('textbox', { name: 'Comment' }), 'Unsent thought')
      expect(draftWords()).toEqual(['brave new'])

      api.documents.set(DOC, { ...api.documents.get(DOC)!, role: 'viewer' })
      await act(async () => {
        await live().config.token()
      })
      await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Comments' })).not.toBeInTheDocument())
      expect(draftWords()).toEqual([])

      api.documents.set(DOC, { ...api.documents.get(DOC)!, role: 'commenter' })
      await act(async () => {
        await live().config.token()
      })

      const button = await screen.findByRole('button', { name: /^Comments/ })
      expect(button).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByRole('complementary', { name: 'Comments' })).not.toBeInTheDocument()
      const reopened = await openPanel(user)
      expect(within(reopened).queryByRole('textbox', { name: 'Comment' })).not.toBeInTheDocument()
      expect(draftWords()).toEqual([])
    })

    it('forget what they had loaded when access is lost, so a later promotion starts from the server’s answer', async () => {
      api.addThread(DOC, { quote: 'brave new', comments: [{ body: 'Confidential remark' }] })
      const { user } = await openWithText('commenter')
      const first = await openPanel(user)
      await within(first).findByText('Confidential remark')
      api.documents.set(DOC, { ...api.documents.get(DOC)!, role: 'viewer' })
      await act(async () => {
        await live().config.token()
      })
      await waitFor(() => expect(screen.queryByRole('button', { name: /^Comments/ })).not.toBeInTheDocument())

      // Promoted again, but the server is slow to answer: nothing from before may stand in for its answer.
      const original = globalThis.fetch
      let release: () => void = () => undefined
      vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
        pathOf(input).endsWith('/threads') && (init?.method ?? 'GET') === 'GET'
          ? new Promise<Response>((resolve) => {
              release = () => resolve(original(input, init))
            })
          : original(input, init),
      )
      api.documents.set(DOC, { ...api.documents.get(DOC)!, role: 'commenter' })
      await act(async () => {
        await live().config.token()
      })
      await user.click(await screen.findByRole('button', { name: /^Comments/ }))
      const panel = screen.getByRole('complementary', { name: 'Comments' })

      expect(within(panel).getByText('Loading comments…')).toBeInTheDocument()
      expect(within(panel).queryByText('Confidential remark')).not.toBeInTheDocument()
      release()
      expect(await within(panel).findByText('Confidential remark')).toBeInTheDocument()
    })
  })

  describe('reading', () => {
    it('shows the count of open threads on the button, and lists them in the panel', async () => {
      api.addThread(DOC, { quote: 'brave new', comments: [{ author_name: 'Fran Friend', body: 'Is this right?' }] })
      api.addThread(DOC, { quote: 'world', resolved: true, resolved_at: '2026-01-03T03:04:05Z', resolved_by_name: 'Olive Owner' })
      const { user } = await openWithText('commenter')

      expect(await screen.findByRole('button', { name: 'Comments (1)' })).toBeInTheDocument()
      const panel = await openPanel(user)

      const card = within(panel).getByRole('article', { name: 'Comment thread on “brave new”' })
      expect(within(card).getByText('Fran Friend')).toBeInTheDocument()
      expect(within(card).getByText('Is this right?')).toBeInTheDocument()
      expect(within(panel).queryByRole('article', { name: /“world”/ })).not.toBeInTheDocument()
    })

    it('keeps resolved threads on their own tab, and says who resolved them', async () => {
      api.addThread(DOC, { quote: 'world', resolved: true, resolved_at: '2026-01-03T03:04:05Z', resolved_by_name: 'Olive Owner' })
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)
      expect(within(panel).getByText('No open comments. Select some words and add one.')).toBeInTheDocument()

      await user.click(within(panel).getByRole('button', { name: 'Resolved (1)' }))

      expect(within(panel).getByRole('article', { name: /“world”/ })).toHaveTextContent('Resolved by Olive Owner')
    })

    it('highlights the words of each open thread in the document, and not resolved ones', async () => {
      api.addThread(DOC, { quote: 'brave new' })
      api.addThread(DOC, { quote: 'world', resolved: true, resolved_at: '2026-01-03T03:04:05Z' })
      await openWithText('commenter')

      await waitFor(() => expect(highlighted()).toEqual(['brave new']))
    })

    it('shows comment text as text, never as markup', async () => {
      api.addThread(DOC, { comments: [{ body: '<img src=x onerror="window.pwned=1"> <b>bold?</b>' }] })
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)

      expect(within(panel).getByText('<img src=x onerror="window.pwned=1"> <b>bold?</b>')).toBeInTheDocument()
      expect(panel.querySelector('img, b')).toBeNull()
    })

    it('marks a thread whose words are gone, and says what the comment still has', async () => {
      api.addThread(DOC, { quote: 'words that were deleted' })
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)

      expect(await within(panel).findByText(/deleted or changed too much to find/)).toBeInTheDocument()
      expect(highlighted()).toEqual([])
    })

    it('marks a thread that was found again by its words as approximate', async () => {
      api.addThread(DOC, { quote: 'brave new' })
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)

      expect(await within(panel).findByText(/Found again by its words/)).toBeInTheDocument()
    })

    it('makes a card active when it is clicked, and its words stand out', async () => {
      api.addThread(DOC, { quote: 'brave new' })
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)
      await waitFor(() => expect(highlighted()).toEqual(['brave new']))

      await user.click(within(panel).getByRole('button', { name: '“brave new”' }))

      expect(within(panel).getByRole('button', { name: '“brave new”' })).toHaveAttribute('aria-current', 'true')
      expect(document.querySelector('.comment-highlight-active')?.textContent).toBe('brave new')
    })

    it('opens the panel and activates the card when a highlight in the text is clicked', async () => {
      api.addThread(DOC, { quote: 'brave new', comments: [{ body: 'Is this right?' }] })
      await openWithText('commenter')
      await waitFor(() => expect(highlighted()).toEqual(['brave new']))
      expect(screen.queryByRole('complementary', { name: 'Comments' })).not.toBeInTheDocument()

      fireEvent.click(document.querySelector('.comment-highlight') as HTMLElement)

      const panel = await screen.findByRole('complementary', { name: 'Comments' })
      expect(await within(panel).findByRole('button', { name: '“brave new”' })).toHaveAttribute('aria-current', 'true')
    })

    it('follows a click on a highlight to the tab its thread is on', async () => {
      api.addThread(DOC, { quote: 'world', resolved: true, resolved_at: '2026-01-03T03:04:05Z' })
      api.addThread(DOC, { quote: 'brave new' })
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)
      await user.click(within(panel).getByRole('button', { name: 'Resolved (1)' }))
      await user.click(within(panel).getByRole('button', { name: '“world”' })) // resolved: now shown in the text too
      await waitFor(() => expect(highlighted()).toContain('world'))

      fireEvent.click(Array.from(document.querySelectorAll('.comment-highlight')).find((el) => el.textContent === 'brave new') as HTMLElement)

      expect(await within(panel).findByRole('button', { name: '“brave new”' })).toBeInTheDocument()
      expect(within(panel).getByRole('button', { name: 'Open (1)' })).toHaveAttribute('aria-pressed', 'true')
    })
  })

  describe('starting a comment', () => {
    const POST_THREAD = `POST /api/documents/${DOC}/threads`

    /** Select `words`, press "Comment on selection", and write `text` in the box. */
    async function draft(user: ReturnType<typeof userEvent.setup>, panel: HTMLElement, words: string, text: string) {
      select(words)
      const start = within(panel).getByRole('button', { name: 'Comment on selection' })
      await waitFor(() => expect(start).toBeEnabled())
      await user.click(start)
      await user.type(within(panel).getByRole('textbox', { name: 'Comment' }), text)
    }

    it('needs some words selected, and says so', async () => {
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)

      expect(within(panel).getByRole('button', { name: 'Comment on selection' })).toBeDisabled()
      expect(within(panel).getByText('Select some words in the document to start a comment.')).toBeInTheDocument()

      select('brave new')
      await waitFor(() => expect(within(panel).getByRole('button', { name: 'Comment on selection' })).toBeEnabled())
      expect(within(panel).getByText('Comment on the words you selected.')).toBeInTheDocument()
    })

    it('keeps the words marked while the comment is written, then makes it a thread and shows where it is', async () => {
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)

      await draft(user, panel, 'brave new', 'Should this say "bold"?')

      expect(draftWords()).toEqual(['brave new'])
      expect(within(panel).getByText('Commenting on “brave new”')).toBeInTheDocument()

      await user.click(within(panel).getByRole('button', { name: 'Comment' }))

      const card = await within(panel).findByRole('article', { name: 'Comment thread on “brave new”' })
      expect(within(card).getByText('Should this say "bold"?')).toBeInTheDocument()
      expect(within(card).getByText('Olive Owner')).toBeInTheDocument()
      expect(draftWords()).toEqual([]) // no longer a draft: it is a thread now
      await waitFor(() => expect(document.querySelector('.comment-highlight-active')?.textContent).toBe('brave new'))
      expect(within(panel).getByRole('button', { name: 'Comment on selection' })).toBeInTheDocument()
    })

    it('sends the quote, the text and an anchor made of Yjs positions, with the CSRF token', async () => {
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)

      await draft(user, panel, 'brave new', 'A note')
      await user.click(within(panel).getByRole('button', { name: 'Comment' }))

      await waitFor(() => expect(api.callsTo('POST', `/api/documents/${DOC}/threads`)).toHaveLength(1))
      const call = api.callsTo('POST', `/api/documents/${DOC}/threads`)[0]!
      expect(call.csrfHeader).not.toBeNull()
      expect(call.body).toMatchObject({ quote: 'brave new', body: 'A note' })
      const { anchor } = call.body as { anchor: { start: { item: { client: number } }; end: { item: { client: number } } } }
      expect(typeof anchor.start.item.client).toBe('number')
      expect(typeof anchor.end.item.client).toBe('number')
    })

    it('drops the draft, and its marking, on Cancel', async () => {
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)
      await draft(user, panel, 'brave new', 'never mind')

      await user.click(within(panel).getByRole('button', { name: 'Cancel' }))

      expect(draftWords()).toEqual([])
      expect(within(panel).queryByRole('textbox', { name: 'Comment' })).not.toBeInTheDocument()
      expect(api.callsTo('POST', `/api/documents/${DOC}/threads`)).toEqual([])
    })

    it('will not send an empty comment', async () => {
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)
      await draft(user, panel, 'brave new', '   ')

      expect(within(panel).getByRole('button', { name: 'Comment' })).toBeDisabled()
    })

    it('sends with Ctrl+Enter', async () => {
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)
      await draft(user, panel, 'brave new', 'quick')

      await user.keyboard('{Control>}{Enter}{/Control}')

      await waitFor(() => expect(api.callsTo('POST', `/api/documents/${DOC}/threads`)).toHaveLength(1))
    })

    it('keeps what was typed, and shows why, when the server refuses it', async () => {
      api.once(POST_THREAD, apiError(422, 'validation_error', 'Check the comment.', { fields: { body: ['Write something before sending.'] } }))
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)
      await draft(user, panel, 'brave new', 'x')

      await user.click(within(panel).getByRole('button', { name: 'Comment' }))

      expect(await within(panel).findByText('Write something before sending.')).toBeInTheDocument()
      expect(within(panel).getByRole('textbox', { name: 'Comment' })).toHaveValue('x')
      expect(draftWords()).toEqual(['brave new'])
    })

    it('shows the server’s message when the document has too many threads', async () => {
      api.once(POST_THREAD, apiError(409, 'thread_limit', 'This document already has the most comment threads it can hold.'))
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)
      await draft(user, panel, 'brave new', 'one too many')

      await user.click(within(panel).getByRole('button', { name: 'Comment' }))

      expect(await within(panel).findByText(/already has the most comment threads/)).toBeInTheDocument()
    })

    it('says how long to wait when the server is rate limiting', async () => {
      api.once(POST_THREAD, { status: 429, body: { code: 'rate_limited', detail: 'Slow down.' }, headers: { 'Retry-After': '120' } })
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)
      await draft(user, panel, 'brave new', 'fast')

      await user.click(within(panel).getByRole('button', { name: 'Comment' }))

      expect(await within(panel).findByText(/Please wait about 2 minutes/)).toBeInTheDocument()
    })

    it('does not leave a finished draft behind if the panel is closed while it is being sent', async () => {
      const original = globalThis.fetch
      let release: () => void = () => undefined
      vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
        init?.method === 'POST' && pathOf(input).endsWith('/threads')
          ? new Promise<Response>((resolve) => {
              release = () => resolve(original(input, init))
            })
          : original(input, init),
      )
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)
      await draft(user, panel, 'brave new', 'on its way')
      await user.click(within(panel).getByRole('button', { name: 'Comment' }))
      await waitFor(() => expect(within(panel).getByRole('button', { name: 'Sending…' })).toBeDisabled())

      await user.click(within(panel).getByRole('button', { name: 'Close' }))
      release()

      await waitFor(() => expect(draftWords()).toEqual([])) // finished, so not a draft any more
      const reopened = await openPanel(user)
      expect(within(reopened).queryByRole('textbox', { name: 'Comment' })).not.toBeInTheDocument()
      expect(await within(reopened).findByRole('article', { name: 'Comment thread on “brave new”' })).toBeInTheDocument()
    })

    it('offers an "Add comment" button beside the words a person selects, which opens the panel with the draft', async () => {
      const { user } = await openWithText('commenter') // read-only: the editor is not even focusable
      const text = editorInstance().view.dom.querySelector('p')?.firstChild as Text
      // A mouse selection sets the browser's selection; ProseMirror reads it from there.
      act(() => {
        window.getSelection()?.setBaseAndExtent(text, 6, text, 15)
        document.dispatchEvent(new Event('selectionchange'))
      })

      await user.click(await screen.findByRole('button', { name: 'Add comment' }))

      const panel = await screen.findByRole('complementary', { name: 'Comments' })
      expect(within(panel).getByText('Commenting on “brave new”')).toBeInTheDocument()
      expect(draftWords()).toEqual(['brave new'])
      expect(screen.queryByRole('button', { name: 'Add comment' })).not.toBeInTheDocument()
    })

    it('takes the "Add comment" button away when the selection moves out of the document', async () => {
      await openWithText('commenter')
      const text = editorInstance().view.dom.querySelector('p')?.firstChild as Text
      act(() => {
        window.getSelection()?.setBaseAndExtent(text, 6, text, 15)
        document.dispatchEvent(new Event('selectionchange'))
      })
      expect(await screen.findByRole('button', { name: 'Add comment' })).toBeInTheDocument()

      act(() => {
        window.getSelection()?.removeAllRanges()
        document.dispatchEvent(new Event('selectionchange'))
      })

      await waitFor(() => expect(screen.queryByRole('button', { name: 'Add comment' })).not.toBeInTheDocument())
    })

    it('does not offer "Add comment" to someone who may not comment', async () => {
      await openWithText('viewer')
      const text = editorInstance().view.dom.querySelector('p')?.firstChild as Text
      act(() => {
        window.getSelection()?.setBaseAndExtent(text, 6, text, 15)
        document.dispatchEvent(new Event('selectionchange'))
      })
      await new Promise((resolve) => setTimeout(resolve, 50))

      expect(screen.queryByRole('button', { name: 'Add comment' })).not.toBeInTheDocument()
    })
  })

  describe('answering and tidying', () => {
    const THREAD = (id: string) => `/api/documents/${DOC}/threads/${id}`

    it('replies', async () => {
      const thread = api.addThread(DOC, { quote: 'brave new', comments: [{ body: 'Is this right?' }] })
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)

      await user.click(within(panel).getByRole('button', { name: 'Reply' }))
      await user.type(within(panel).getByRole('textbox', { name: 'Reply' }), 'Yes, it is.')
      await user.click(within(panel).getByRole('button', { name: 'Reply' }))

      expect(await within(panel).findByText('Yes, it is.')).toBeInTheDocument()
      expect(api.callsTo('POST', `${THREAD(thread.id)}/comments`)[0]?.body).toEqual({ body: 'Yes, it is.' })
      expect(within(panel).queryByRole('textbox', { name: 'Reply' })).not.toBeInTheDocument()
    })

    it('resolves a thread, which moves it to the Resolved tab and takes its highlight away, and reopens it', async () => {
      const thread = api.addThread(DOC, { quote: 'brave new' })
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)
      await waitFor(() => expect(highlighted()).toEqual(['brave new']))

      await user.click(within(panel).getByRole('button', { name: 'Resolve' }))

      await waitFor(() => expect(within(panel).getByRole('button', { name: 'Resolved (1)' })).toBeInTheDocument())
      expect(api.callsTo('PATCH', THREAD(thread.id))[0]?.body).toEqual({ resolved: true })
      expect(within(panel).getByText('No open comments. Select some words and add one.')).toBeInTheDocument()
      await waitFor(() => expect(highlighted()).toEqual([]))

      await user.click(within(panel).getByRole('button', { name: 'Resolved (1)' }))
      await user.click(within(panel).getByRole('button', { name: 'Reopen' }))

      expect(api.callsTo('PATCH', THREAD(thread.id))[1]?.body).toEqual({ resolved: false })
      await waitFor(() => expect(within(panel).getByRole('button', { name: 'Open (1)' })).toBeInTheDocument())
    })

    it('edits only your own comments', async () => {
      const thread = api.addThread(DOC, {
        quote: 'brave new',
        comments: [{ body: 'Theirs', mine: false }, { body: 'Mine', mine: true, author_name: 'Olive Owner' }],
      })
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)
      expect(within(panel).getAllByRole('button', { name: 'Edit' })).toHaveLength(1)

      await user.click(within(panel).getByRole('button', { name: 'Edit' }))
      const box = within(panel).getByRole('textbox', { name: 'Edit comment' })
      expect(box).toHaveValue('Mine')
      await user.clear(box)
      await user.type(box, 'Mine, improved')
      await user.click(within(panel).getByRole('button', { name: 'Save' }))

      expect(await within(panel).findByText('Mine, improved')).toBeInTheDocument()
      expect(within(panel).getByText(/· edited/)).toBeInTheDocument()
      const sent = api.calls.find((call) => call.method === 'PATCH' && call.path.includes('/comments/'))
      expect(sent?.path).toContain(THREAD(thread.id))
      expect(sent?.body).toEqual({ body: 'Mine, improved' })
    })

    it('puts a comment back as it was when editing is cancelled', async () => {
      api.addThread(DOC, { comments: [{ body: 'Mine', mine: true }] })
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)

      await user.click(within(panel).getByRole('button', { name: 'Edit' }))
      await user.type(within(panel).getByRole('textbox', { name: 'Edit comment' }), ' and more')
      await user.click(within(panel).getByRole('button', { name: 'Cancel' }))

      expect(within(panel).getByText('Mine')).toBeInTheDocument()
      expect(api.calls.filter((call) => call.method === 'PATCH')).toEqual([])
    })

    it('deletes a reply of your own after a confirmation, and not before', async () => {
      const thread = api.addThread(DOC, {
        quote: 'brave new',
        comments: [{ body: 'First', mine: false }, { body: 'My reply', mine: true }],
      })
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)
      expect(within(panel).getAllByRole('button', { name: 'Delete' })).toHaveLength(1) // not the other person's comment

      await user.click(within(panel).getByRole('button', { name: 'Delete' }))
      expect(api.calls.filter((call) => call.method === 'DELETE')).toEqual([])
      await user.click(within(panel).getByRole('button', { name: 'Delete for good' }))

      await waitFor(() => expect(within(panel).queryByText('My reply')).not.toBeInTheDocument())
      expect(api.callsTo('DELETE', /\/comments\//)).toHaveLength(1)
      expect(api.callsTo('DELETE', /\/comments\//)[0]?.path).toContain(THREAD(thread.id))
      expect(within(panel).getByText('First')).toBeInTheDocument()
    })

    it('can keep a comment after all, when asked to confirm', async () => {
      api.addThread(DOC, { comments: [{ body: 'First', mine: false }, { body: 'My reply', mine: true }] })
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)

      await user.click(within(panel).getByRole('button', { name: 'Delete' }))
      await user.click(within(panel).getByRole('button', { name: 'Keep' }))

      expect(within(panel).getByText('My reply')).toBeInTheDocument()
      expect(within(panel).getByRole('button', { name: 'Delete' })).toBeInTheDocument()
      expect(api.calls.filter((call) => call.method === 'DELETE')).toEqual([])
    })

    it('offers the owner a delete on everyone’s replies', async () => {
      api.addThread(DOC, { comments: [{ body: 'First', mine: false }, { body: 'Second', mine: false }] })
      const { user } = await openWithText('owner')
      const panel = await openPanel(user)

      expect(within(panel).getAllByRole('button', { name: 'Delete' })).toHaveLength(2)
    })

    it('has no separate delete on a thread’s only comment: the thread is what is deleted', async () => {
      api.addThread(DOC, { mine: true, comments: [{ body: 'Only', mine: true }] })
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)

      expect(within(panel).queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument()
      expect(within(panel).getByRole('button', { name: 'Delete thread' })).toBeInTheDocument()
    })

    it('deletes a whole thread you started, after a confirmation', async () => {
      const thread = api.addThread(DOC, { mine: true, quote: 'brave new', comments: [{ body: 'Only', mine: true }] })
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)

      await user.click(within(panel).getByRole('button', { name: 'Delete thread' }))
      await user.click(within(panel).getByRole('button', { name: 'Delete for good' }))

      await waitFor(() => expect(within(panel).queryByRole('article')).not.toBeInTheDocument())
      expect(api.callsTo('DELETE', THREAD(thread.id))).toHaveLength(1)
      await waitFor(() => expect(highlighted()).toEqual([]))
    })

    it('offers deleting a thread to its starter and to the owner, but not to someone else', async () => {
      api.addThread(DOC, { mine: false, quote: 'brave new', comments: [{ body: 'Theirs', mine: false }] })
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)
      expect(within(panel).queryByRole('button', { name: 'Delete thread' })).not.toBeInTheDocument()
    })

    it('offers the owner a delete on any thread', async () => {
      api.addThread(DOC, { mine: false, comments: [{ body: 'Theirs', mine: false }] })
      const { user } = await openWithText('owner')
      const panel = await openPanel(user)
      expect(within(panel).getByRole('button', { name: 'Delete thread' })).toBeInTheDocument()
    })

    it('shows why an action failed, and leaves the thread alone', async () => {
      const thread = api.addThread(DOC, { quote: 'brave new' })
      api.once(`PATCH ${THREAD(thread.id)}`, apiError(404, 'not_found', 'That thread no longer exists.'))
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)

      await user.click(within(panel).getByRole('button', { name: 'Resolve' }))

      expect(await within(panel).findByText('That thread no longer exists.')).toBeInTheDocument()
      expect(within(panel).getByRole('article', { name: /“brave new”/ })).toBeInTheDocument()
    })

    it('keeps a reply’s text when sending fails, so it can be tried again', async () => {
      const thread = api.addThread(DOC, { quote: 'brave new' })
      api.failOnce(`POST ${THREAD(thread.id)}/comments`)
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)

      await user.click(within(panel).getByRole('button', { name: 'Reply' }))
      await user.type(within(panel).getByRole('textbox', { name: 'Reply' }), 'Careful words')
      await user.click(within(panel).getByRole('button', { name: 'Reply' }))

      expect(await within(panel).findByText(/Cannot reach the server/)).toBeInTheDocument()
      expect(within(panel).getByRole('textbox', { name: 'Reply' })).toHaveValue('Careful words')

      await user.click(within(panel).getByRole('button', { name: 'Reply' }))
      expect(await within(panel).findByText('Careful words')).toBeInTheDocument()
    })
  })

  describe('staying current', () => {
    it('asks for the list again when the server says something changed, once for a burst', async () => {
      const { user } = await openWithText('commenter')
      await openPanel(user)
      expect(reloads()).toHaveLength(1)

      api.addThread(DOC, { comments: [{ body: 'Posted by someone else' }] })
      serverSays({ type: 'comments.changed' })
      serverSays({ type: 'comments.changed' })
      serverSays({ type: 'comments.changed' })

      expect(await screen.findByText('Posted by someone else')).toBeInTheDocument()
      await new Promise((resolve) => setTimeout(resolve, 400))
      expect(reloads()).toHaveLength(2)
    })

    it('ignores messages that are not that notice', async () => {
      const { user } = await openWithText('commenter')
      await openPanel(user)

      serverSays({ type: 'versions.changed' })
      serverSays({ type: 'comments.changed.extra' })
      serverSays('comments.changed')
      emit(() => live().emit('stateless', { payload: 'not json at all' }))
      await new Promise((resolve) => setTimeout(resolve, 400))

      expect(reloads()).toHaveLength(1)
    })

    it('asks again when the connection comes back, since notices sent meanwhile were missed', async () => {
      const { user } = await openWithText('commenter')
      await openPanel(user)
      emit(() => live().config.onStatus({ status: 'disconnected' }))

      emit(() => live().config.onStatus({ status: 'connected' }))

      await waitFor(() => expect(reloads()).toHaveLength(2))
    })

    it('says writing needs a connection while offline, keeps what had loaded, and allows it again afterwards', async () => {
      api.addThread(DOC, { quote: 'brave new', comments: [{ body: 'Still here' }] })
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)
      select('brave new')

      emit(() => live().config.onStatus({ status: 'disconnected' }))

      expect(await within(panel).findByText(/Comments need a connection/)).toBeInTheDocument()
      expect(within(panel).getByText('Still here')).toBeInTheDocument()
      expect(within(panel).getByRole('button', { name: 'Reply' })).toBeDisabled()
      expect(within(panel).getByRole('button', { name: 'Resolve' })).toBeDisabled()
      expect(within(panel).getByRole('button', { name: 'Comment on selection' })).toBeDisabled()

      emit(() => live().config.onStatus({ status: 'connected' }))

      await waitFor(() => expect(within(panel).getByRole('button', { name: 'Reply' })).toBeEnabled())
    })

    it('shows what went wrong loading the list, and loads it on request', async () => {
      api.addThread(DOC, { quote: 'brave new', comments: [{ body: 'Loaded at last' }] })
      api.once(`GET /api/documents/${DOC}/threads`, apiError(500, 'server_error', 'The server had a problem.'))
      const { user } = await openWithText('commenter')
      await user.click(await screen.findByRole('button', { name: /^Comments/ }))
      const panel = screen.getByRole('complementary', { name: 'Comments' })

      expect(await within(panel).findByText(/The server had a problem/)).toBeInTheDocument()
      expect(within(panel).queryByText('Loading comments…')).not.toBeInTheDocument()

      await user.click(within(panel).getByRole('button', { name: 'Try again' }))

      expect(await within(panel).findByText('Loaded at last')).toBeInTheDocument()
      expect(within(panel).queryByText(/The server had a problem/)).not.toBeInTheDocument()
    })
  })

  describe('sharing the side column with history', () => {
    it('shows one panel at a time', async () => {
      const { user } = await openWithText('editor')
      await user.click(await screen.findByRole('button', { name: 'History' }))
      expect(await screen.findByRole('complementary', { name: 'Version history' })).toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: /^Comments/ }))

      expect(screen.getByRole('complementary', { name: 'Comments' })).toBeInTheDocument()
      expect(screen.queryByRole('complementary', { name: 'Version history' })).not.toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'History' }))

      expect(screen.getByRole('complementary', { name: 'Version history' })).toBeInTheDocument()
      expect(screen.queryByRole('complementary', { name: 'Comments' })).not.toBeInTheDocument()
    })

    it('closes with the Comments button, and with Close', async () => {
      const { user } = await openWithText('commenter')
      const panel = await openPanel(user)
      await user.click(screen.getByRole('button', { name: /^Comments/ }))
      expect(screen.queryByRole('complementary', { name: 'Comments' })).not.toBeInTheDocument()

      const reopened = await openPanel(user)
      await user.click(within(reopened).getByRole('button', { name: 'Close' }))

      expect(screen.queryByRole('complementary', { name: 'Comments' })).not.toBeInTheDocument()
      expect(panel).not.toBeInTheDocument()
    })
  })
})

