import { HocuspocusProvider } from '@hocuspocus/provider'
import * as Y from 'yjs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { loadConfig } from '../src/config.js'
import { createLogger } from '../src/logger.js'
import { createSyncApp, type SyncApp } from '../src/server.js'

let app: SyncApp
let port: number
let baseUrl: string

beforeEach(async () => {
  // Port 0 asks the OS for a free port so parallel test files never collide.
  const config = { ...loadConfig({}), shutdownTimeoutMs: 5000 }
  app = createSyncApp({ ...config, port: 0 }, createLogger('silent'))
  port = await app.start()
  baseUrl = `http://127.0.0.1:${port}`
})

afterEach(async () => {
  await app.shutdown('test cleanup')
})

describe('HTTP routes', () => {
  it('reports liveness on /healthz', async () => {
    const response = await fetch(`${baseUrl}/healthz`)

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'ok' })
    expect(response.headers.get('cache-control')).toBe('no-store')
  })

  it('reports readiness on /readyz', async () => {
    const response = await fetch(`${baseUrl}/readyz`)

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'ok' })
  })

  it('fails readiness but keeps liveness while draining', async () => {
    app.drain()

    const readyz = await fetch(`${baseUrl}/readyz`)
    const healthz = await fetch(`${baseUrl}/healthz`)

    expect(readyz.status).toBe(503)
    expect(await readyz.json()).toEqual({ status: 'draining' })
    expect(healthz.status).toBe(200)
  })

  it('answers 404 for unknown paths instead of the default Hocuspocus welcome page', async () => {
    const response = await fetch(`${baseUrl}/`)

    expect(response.status).toBe(404)
    expect(await response.text()).not.toContain('Welcome to Hocuspocus')
  })

  it('answers 405 with an Allow header for non-GET probes', async () => {
    const response = await fetch(`${baseUrl}/healthz`, { method: 'POST' })

    expect(response.status).toBe(405)
    expect(response.headers.get('allow')).toBe('GET, HEAD')
  })
})

describe('WebSocket access', () => {
  async function connectWithAnyToken(): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no authentication failure received')), 4000)
      const provider = new HocuspocusProvider({
        url: `ws://127.0.0.1:${port}`,
        name: 'some-document',
        document: new Y.Doc(),
        token: 'anything',
        onAuthenticationFailed: ({ reason }) => {
          clearTimeout(timer)
          provider.destroy()
          resolve(reason)
        },
      })
    })
  }

  it('rejects every document connection until real authentication exists', async () => {
    expect(await connectWithAnyToken()).toBe('Forbidden')
    // A rejected client must never cause a document to be loaded into memory.
    expect(app.server.hocuspocus.getDocumentsCount()).toBe(0)
  })

  it('does not print a stack trace for each rejected connection', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await connectWithAnyToken()

    expect(consoleError).not.toHaveBeenCalled()
    consoleError.mockRestore()
  })
})

describe('shutdown', () => {
  it('completes gracefully and stops accepting connections', async () => {
    expect(await app.shutdown('test')).toBe('closed')

    await expect(fetch(`${baseUrl}/healthz`)).rejects.toThrow()
  })

  it('is safe to call more than once', async () => {
    await app.shutdown('first')

    await expect(app.shutdown('second')).resolves.toBe('closed')
  })
})
