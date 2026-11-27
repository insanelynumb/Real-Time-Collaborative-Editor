import { isDocumentId } from '@collab/editor-schema'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import App from './App.tsx'

// The real provider is exercised against a real server by the sync service's tests (and in a real
// browser). Here a fake lets us drive every connection state deterministically.
interface FakeProviderConfig {
  url: string
  name: string
  onStatus: (data: { status: 'connecting' | 'connected' | 'disconnected' }) => void
  onSynced: (data: { state: boolean }) => void
  onUnsyncedChanges: (data: { number: number }) => void
  onAuthenticationFailed: (data: { reason: string }) => void
}
interface FakeProvider {
  config: FakeProviderConfig
  destroyed: boolean
}
const fake = vi.hoisted(() => ({ instances: [] as FakeProvider[] }))

vi.mock('@hocuspocus/provider', () => ({
  HocuspocusProvider: class {
    config: FakeProviderConfig
    destroyed = false
    constructor(config: FakeProviderConfig) {
      this.config = config
      fake.instances.push(this)
    }
    destroy() {
      this.destroyed = true
    }
  },
}))

const VALID_ID = '92238aaf-14af-4afd-b598-b6fba615ae83'

function LocationProbe() {
  return <output data-testid="path">{useLocation().pathname}</output>
}

function renderAt(path: string, { strict = false } = {}) {
  const tree = (
    <MemoryRouter initialEntries={[path]}>
      <App />
      <LocationProbe />
    </MemoryRouter>
  )
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree)
}

/** The provider the page is currently using (the most recently created one). */
const live = () => fake.instances[fake.instances.length - 1] as FakeProvider
const emit = (fn: () => void) => act(fn)

beforeEach(() => {
  fake.instances.length = 0
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('routing', () => {
  it('visiting / creates a new document with a valid canonical id and redirects to it', () => {
    renderAt('/')

    const path = screen.getByTestId('path').textContent
    expect(path).toMatch(/^\/d\//)
    expect(isDocumentId(path?.slice('/d/'.length) ?? '')).toBe(true)
    expect(fake.instances).toHaveLength(1)
  })

  it.each([
    ['text that is not an id', '/d/not-a-uuid'],
    ['a browser asking for the favicon (the old app created a "room" for it)', '/d/favicon.ico'],
    ['an uppercase UUID, which would split one document in two', `/d/${VALID_ID.toUpperCase()}`],
  ])('shows an invalid-link page and never connects for %s', (_label, path) => {
    renderAt(path)

    expect(screen.getByRole('heading', { name: /not valid/i })).toBeInTheDocument()
    expect(fake.instances).toHaveLength(0)
  })

  it('shows a not-found page for unknown paths', () => {
    renderAt('/nowhere')

    expect(screen.getByRole('heading', { name: /page not found/i })).toBeInTheDocument()
    expect(fake.instances).toHaveLength(0)
  })
})

describe('opening a document', () => {
  it('connects to the sync service for that document id', () => {
    renderAt(`/d/${VALID_ID}`)

    expect(fake.instances).toHaveLength(1)
    expect(live().config.name).toBe(VALID_ID)
    expect(live().config.url).toBe('ws://localhost:1234')
  })

  it('shows a loading state, and mounts the editor only AFTER the first sync', async () => {
    renderAt(`/d/${VALID_ID}`)

    expect(screen.getByText('Loading document…')).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Document' })).not.toBeInTheDocument()

    emit(() => live().config.onSynced({ state: true }))

    expect(await screen.findByRole('textbox', { name: 'Document' })).toBeInTheDocument()
    expect(screen.getByRole('toolbar', { name: 'Formatting' })).toBeInTheDocument()
    expect(screen.queryByText('Loading document…')).not.toBeInTheDocument()
  })

  it('reflects the connection state to the user', async () => {
    renderAt(`/d/${VALID_ID}`)
    emit(() => {
      live().config.onStatus({ status: 'connected' })
      live().config.onSynced({ state: true })
    })
    await screen.findByRole('textbox', { name: 'Document' })

    expect(screen.getByText('All changes synced')).toBeInTheDocument()

    emit(() => live().config.onUnsyncedChanges({ number: 3 }))
    expect(screen.getByText('Syncing…')).toBeInTheDocument()

    emit(() => live().config.onStatus({ status: 'disconnected' }))
    expect(screen.getByText(/held in this tab/i)).toBeInTheDocument()
    // The editor stays on screen while offline: the user can keep typing.
    expect(screen.getByRole('textbox', { name: 'Document' })).toBeInTheDocument()

    emit(() => {
      live().config.onStatus({ status: 'connected' })
      live().config.onUnsyncedChanges({ number: 0 })
    })
    expect(screen.getByText('All changes synced')).toBeInTheDocument()
  })

  it('shows an error, and no editor, when the server refuses the connection', () => {
    renderAt(`/d/${VALID_ID}`)

    emit(() => live().config.onAuthenticationFailed({ reason: 'Forbidden' }))

    const alert = screen.getByRole('alert')
    expect(within(alert).getByRole('heading', { name: /can’t be opened/i })).toBeInTheDocument()
    expect(alert).toHaveTextContent('Forbidden')
    expect(screen.queryByRole('textbox', { name: 'Document' })).not.toBeInTheDocument()
  })

  it('closes the connection when the page is left', () => {
    const { unmount } = renderAt(`/d/${VALID_ID}`)
    const provider = live()

    unmount()

    expect(provider.destroyed).toBe(true)
  })

  it('closes the connection and opens a new one when moving to another document', async () => {
    const user = userEvent.setup()
    renderAt(`/d/${VALID_ID}`)
    const first = live()

    await user.click(screen.getByRole('link', { name: 'New document' }))

    expect(first.destroyed).toBe(true)
    expect(fake.instances).toHaveLength(2)
    expect(live().config.name).not.toBe(VALID_ID)
    expect(live().destroyed).toBe(false)
  })

  it('ignores late events from a destroyed provider (React StrictMode runs effects twice)', async () => {
    renderAt(`/d/${VALID_ID}`, { strict: true })
    expect(fake.instances).toHaveLength(2) // StrictMode: created, cleaned up, created again
    const [dead, alive] = fake.instances as [FakeProvider, FakeProvider]
    expect(dead.destroyed).toBe(true)

    emit(() => dead.config.onSynced({ state: true })) // a straggler from the destroyed one
    expect(screen.getByText('Loading document…')).toBeInTheDocument()

    emit(() => alive.config.onSynced({ state: true }))
    expect(await screen.findByRole('textbox', { name: 'Document' })).toBeInTheDocument()
  })
})

describe('copy link', () => {
  const stubClipboard = (writeText: (text: string) => Promise<void>) =>
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

  it('copies the document link and confirms', async () => {
    const user = userEvent.setup()
    const writeText = vi.fn().mockResolvedValue(undefined)
    stubClipboard(writeText)
    renderAt(`/d/${VALID_ID}`)

    await user.click(screen.getByRole('button', { name: 'Copy link' }))

    expect(writeText).toHaveBeenCalledWith(window.location.href)
    expect(await screen.findByText('Link copied')).toBeInTheDocument()
  })

  it('says so, instead of failing silently, when the browser refuses', async () => {
    const user = userEvent.setup()
    stubClipboard(() => Promise.reject(new Error('denied')))
    renderAt(`/d/${VALID_ID}`)

    await user.click(screen.getByRole('button', { name: 'Copy link' }))

    expect(await screen.findByText(/could not copy/i)).toBeInTheDocument()
  })
})
