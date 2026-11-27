import { randomUUID } from 'node:crypto'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { startTestApp, type TestApp } from './helpers/app.js'
import { connectClient, withTimeout } from './helpers/client.js'

let running: TestApp | undefined

afterEach(async () => {
  await running?.stop()
  running = undefined
})

describe('HTTP routes', () => {
  it('reports liveness on /healthz', async () => {
    running = await startTestApp()

    const response = await fetch(`http://127.0.0.1:${running.port}/healthz`)

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'ok' })
    expect(response.headers.get('cache-control')).toBe('no-store')
  })

  it('reports readiness, including the database check, on /readyz', async () => {
    running = await startTestApp()

    const response = await fetch(`http://127.0.0.1:${running.port}/readyz`)

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'ok', checks: { database: 'ok' } })
  })

  it('fails readiness, but NOT liveness, when the database is unavailable', async () => {
    running = await startTestApp(
      {},
      { checkDatabase: () => Promise.reject(new Error('password authentication failed for user collab')) },
    )

    const ready = await fetch(`http://127.0.0.1:${running.port}/readyz`)
    const live = await fetch(`http://127.0.0.1:${running.port}/healthz`)

    expect(ready.status).toBe(503)
    expect(await ready.json()).toEqual({ status: 'unavailable', checks: { database: 'fail' } })
    expect(live.status).toBe(200) // a database outage must never get a healthy process restarted
  })

  it('does not leak database error details through /readyz', async () => {
    running = await startTestApp(
      {},
      { checkDatabase: () => Promise.reject(new Error('password authentication failed for user collab')) },
    )

    const body = await (await fetch(`http://127.0.0.1:${running.port}/readyz`)).text()

    expect(body).not.toContain('password')
  })

  it('fails readiness but keeps liveness while draining', async () => {
    running = await startTestApp()
    running.app.drain()

    const readyz = await fetch(`http://127.0.0.1:${running.port}/readyz`)
    const healthz = await fetch(`http://127.0.0.1:${running.port}/healthz`)

    expect(readyz.status).toBe(503)
    expect(await readyz.json()).toEqual({ status: 'draining' })
    expect(healthz.status).toBe(200)
  })

  it('answers 404 for unknown paths instead of the default Hocuspocus welcome page', async () => {
    running = await startTestApp()

    const response = await fetch(`http://127.0.0.1:${running.port}/`)

    expect(response.status).toBe(404)
    expect(await response.text()).not.toContain('Welcome to Hocuspocus')
  })

  it('answers 405 with an Allow header for non-GET probes', async () => {
    running = await startTestApp()

    const response = await fetch(`http://127.0.0.1:${running.port}/healthz`, { method: 'POST' })

    expect(response.status).toBe(405)
    expect(response.headers.get('allow')).toBe('GET, HEAD')
  })
})

describe('auth mode: deny (the default)', () => {
  it('rejects every connection, even for a valid document id', async () => {
    running = await startTestApp({ SYNC_AUTH_MODE: 'deny' })
    const client = connectClient(running.port, randomUUID())

    expect(await withTimeout(client.rejected, 5000, 'rejection')).toBe('Forbidden')
    expect(running.app.server.hocuspocus.getDocumentsCount()).toBe(0) // nothing was loaded
    client.destroy()
  })

  it('does not print a stack trace for each rejected connection', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    running = await startTestApp({ SYNC_AUTH_MODE: 'deny' })
    const client = connectClient(running.port, randomUUID())

    await withTimeout(client.rejected, 5000, 'rejection')

    expect(consoleError).not.toHaveBeenCalled()
    consoleError.mockRestore()
    client.destroy()
  })
})

describe('auth mode: dev-open', () => {
  it('lets a client with a valid document id connect and sync', async () => {
    running = await startTestApp()
    const client = connectClient(running.port, randomUUID())

    await withTimeout(client.synced, 5000, 'first sync')

    expect(running.app.server.hocuspocus.getDocumentsCount()).toBe(1)
    client.destroy()
  })

  it.each([
    'not-a-uuid',
    'ABCDEF01-2345-4678-89AB-CDEF01234567', // valid UUID, wrong case: would split one document in two
    '../../etc/passwd',
    'x'.repeat(5000),
  ])('rejects the invalid document id %j and loads nothing', async (name) => {
    running = await startTestApp()
    const client = connectClient(running.port, name)

    expect(await withTimeout(client.rejected, 5000, 'rejection')).toBe('Forbidden')
    expect(running.app.server.hocuspocus.getDocumentsCount()).toBe(0)
    client.destroy()
  })
})

describe('shutdown', () => {
  it('completes gracefully and stops accepting connections', async () => {
    running = await startTestApp()
    const url = `http://127.0.0.1:${running.port}/healthz`

    expect(await running.app.shutdown('test')).toBe('closed')

    await expect(fetch(url)).rejects.toThrow()
  })

  it('is safe to call more than once', async () => {
    running = await startTestApp()
    await running.app.shutdown('first')

    await expect(running.app.shutdown('second')).resolves.toBe('closed')
  })
})
