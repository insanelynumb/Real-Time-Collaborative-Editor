import type { z } from 'zod'

import { errorBodySchema } from './schemas.ts'

/**
 * A failed API call. `code` is a stable machine-readable string from the server (the UI switches
 * on it, never on the human text); `status` 0 means the request never reached the server.
 */
export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly fields: Record<string, string[]>
  readonly retryAfterSeconds: number | undefined

  constructor(
    status: number,
    code: string,
    message: string,
    fields: Record<string, string[]> = {},
    retryAfterSeconds?: number,
  ) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.fields = fields
    this.retryAfterSeconds = retryAfterSeconds
  }
}

/**
 * The server could not be reached or could not answer: the network is down (status 0), or the web
 * server's proxy has no API behind it (502, 503, 504) or the API itself failed (500). It is NOT a
 * definite answer, so it is the one situation in which the app may fall back to what it saved on this
 * device. A 401, 403, 404 or 422 is the server saying something, and must never be papered over.
 */
export function isUnreachable(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 0 || error.status >= 500)
}

const API_ROOT = '/api'
const CSRF_COOKIE = 'csrftoken'
const CSRF_HEADER = 'X-CSRFToken'

function readCookie(name: string): string | undefined {
  for (const part of document.cookie.split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === name) return decodeURIComponent(rest.join('='))
  }
  return undefined
}

async function parseError(response: Response): Promise<ApiError> {
  const retryAfter = Number(response.headers.get('Retry-After'))
  const retryAfterSeconds = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined
  try {
    const body = errorBodySchema.parse(await response.json())
    return new ApiError(response.status, body.code, body.detail, body.fields, retryAfterSeconds)
  } catch {
    return new ApiError(response.status, 'error', 'Something went wrong. Please try again.', {}, retryAfterSeconds)
  }
}

async function rawFetch(method: string, path: string, body: unknown, csrfToken: string | undefined): Promise<Response> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (csrfToken !== undefined) headers[CSRF_HEADER] = csrfToken
  try {
    return await fetch(`${API_ROOT}${path}`, {
      method,
      headers,
      body: body === undefined ? null : JSON.stringify(body),
      credentials: 'same-origin',
    })
  } catch {
    throw new ApiError(0, 'network', 'Cannot reach the server. Check your connection and try again.')
  }
}

/** A CSRF token for the next write, fetching the cookie first if the browser does not have it yet. */
async function csrfToken(): Promise<string> {
  const existing = readCookie(CSRF_COOKIE)
  if (existing !== undefined) return existing
  const response = await rawFetch('GET', '/auth/csrf', undefined, undefined)
  if (!response.ok) throw await parseError(response)
  const fresh = readCookie(CSRF_COOKIE)
  if (fresh === undefined) throw new ApiError(0, 'csrf_unavailable', 'Your browser is blocking cookies this site needs.')
  return fresh
}

interface RequestOptions<S extends z.ZodType | undefined> {
  body?: unknown
  /** Validates the response body. Omit for endpoints that return nothing (204). */
  schema?: S
}

async function request<S extends z.ZodType | undefined = undefined>(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  { body, schema }: RequestOptions<S> = {},
): Promise<S extends z.ZodType ? z.infer<S> : undefined> {
  const isWrite = method !== 'GET'

  let response = await rawFetch(method, path, body, isWrite ? await csrfToken() : undefined)

  // The server rotates the CSRF token when someone signs in or out. If ours went stale, fetch a
  // fresh one and try exactly once more (a write is only ever repeated when it was refused).
  if (isWrite && response.status === 403) {
    const error = await parseError(response.clone())
    if (error.code === 'csrf_failed') {
      document.cookie = `${CSRF_COOKIE}=; Max-Age=0; path=/`
      response = await rawFetch(method, path, body, await csrfToken())
    }
  }

  if (!response.ok) throw await parseError(response)
  if (schema === undefined || response.status === 204) return undefined as never

  try {
    return schema.parse(await response.json()) as never
  } catch {
    throw new ApiError(response.status, 'bad_response', 'The server sent a reply this app does not understand.')
  }
}

export const api = {
  get: <S extends z.ZodType>(path: string, schema: S) => request('GET', path, { schema }),
  post: <S extends z.ZodType | undefined = undefined>(path: string, body?: unknown, schema?: S) =>
    request('POST', path, { body: body ?? {}, schema }),
  patch: <S extends z.ZodType>(path: string, body: unknown, schema: S) => request('PATCH', path, { body, schema }),
  delete: (path: string) => request('DELETE', path),
}
