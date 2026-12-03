import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { ApiError, api } from './client.ts'
import { describeError } from './describe.ts'
import { shouldRetry } from './queryClient.ts'
import { FakeApi, apiError, reply } from '../test/fakeApi.ts'

let fake: FakeApi

beforeEach(() => {
  fake = new FakeApi()
  fake.install()
})
afterEach(() => {
  vi.unstubAllGlobals()
})

const clearCookie = () => {
  document.cookie = 'csrftoken=; Max-Age=0; path=/'
}

describe('CSRF protection', () => {
  it('sends the CSRF token on every write, and none on reads', async () => {
    await api.get('/auth/me', z.object({ user: z.null() }))
    await api.post('/auth/logout')

    expect(fake.calls[0]?.csrfHeader).toBeNull()
    expect(fake.calls[1]?.csrfHeader).toBe('test-csrf-token')
  })

  it('fetches the CSRF cookie first if the browser does not have it yet', async () => {
    clearCookie()

    await api.post('/auth/logout')

    expect(fake.calls.map((call) => `${call.method} ${call.path}`)).toEqual(['GET /api/auth/csrf', 'POST /api/auth/logout'])
    expect(fake.calls[1]?.csrfHeader).toBe('fresh-csrf-token')
  })

  it('retries a refused write exactly once with a fresh token (the server rotates it on sign-in)', async () => {
    fake.once('POST /api/auth/logout', apiError(403, 'csrf_failed', 'stale'))

    await api.post('/auth/logout')

    expect(fake.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'POST /api/auth/logout',
      'GET /api/auth/csrf',
      'POST /api/auth/logout',
    ])
    expect(fake.calls[2]?.csrfHeader).toBe('fresh-csrf-token')
  })

  it('does not retry forever: a second CSRF refusal is reported', async () => {
    fake.once('POST /api/auth/logout', apiError(403, 'csrf_failed', 'stale'))
    fake.once('POST /api/auth/logout', apiError(403, 'csrf_failed', 'still stale'))

    await expect(api.post('/auth/logout')).rejects.toMatchObject({ status: 403, code: 'csrf_failed' })
    expect(fake.callsTo('POST', '/api/auth/logout')).toHaveLength(2)
  })

  it('never repeats a write that was refused for another reason', async () => {
    fake.once('POST /api/auth/logout', apiError(403, 'forbidden', 'no'))

    await expect(api.post('/auth/logout')).rejects.toMatchObject({ code: 'forbidden' })
    expect(fake.callsTo('POST', '/api/auth/logout')).toHaveLength(1)
  })
})

describe('errors', () => {
  const failing = () => api.get('/documents', z.array(z.unknown()))

  it('turns an error reply into an ApiError carrying the status, code, text and field messages', async () => {
    fake.once(
      'GET /api/documents',
      apiError(422, 'weak_password', 'Pick a stronger password.', { fields: { password: ['Too short.'] } }),
    )

    const error = await failing().catch((e: unknown) => e)

    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({
      status: 422,
      code: 'weak_password',
      message: 'Pick a stronger password.',
      fields: { password: ['Too short.'] },
    })
  })

  it('reads Retry-After so the UI can say how long to wait', async () => {
    fake.once('GET /api/documents', { status: 429, body: { code: 'rate_limited', detail: 'slow down' }, headers: { 'Retry-After': '45' } })

    const error = (await failing().catch((e: unknown) => e)) as ApiError

    expect(error.retryAfterSeconds).toBe(45)
    expect(describeError(error)).toBe('Too many attempts. Please wait about 45 seconds and try again.')
  })

  it('reports a dead network as status 0, not as a crash', async () => {
    fake.failNextWithNetworkError = true

    await expect(failing()).rejects.toMatchObject({ status: 0, code: 'network' })
  })

  it('survives an error reply that is not in the expected shape (a proxy error page, say)', async () => {
    fake.once('GET /api/documents', { status: 502, body: '<html>Bad gateway</html>' })

    await expect(failing()).rejects.toMatchObject({ status: 502, code: 'error' })
  })

  it('rejects a successful reply whose body does not match the contract, instead of passing it on', async () => {
    fake.once('GET /api/documents', reply({ not: 'a list' }))

    await expect(failing()).rejects.toMatchObject({ code: 'bad_response' })
  })

  it('returns nothing for a 204', async () => {
    await expect(api.post('/auth/logout')).resolves.toBeUndefined()
  })
})

describe('retrying failed reads', () => {
  it('does not retry what the server understood and refused', () => {
    for (const status of [400, 401, 403, 404, 422, 429]) {
      expect(shouldRetry(0, new ApiError(status, 'x', 'x'))).toBe(false)
    }
  })

  it('retries failures that may be temporary, a limited number of times', () => {
    expect(shouldRetry(0, new ApiError(0, 'network', 'x'))).toBe(true)
    expect(shouldRetry(1, new ApiError(503, 'x', 'x'))).toBe(true)
    expect(shouldRetry(2, new ApiError(503, 'x', 'x'))).toBe(false)
  })
})
