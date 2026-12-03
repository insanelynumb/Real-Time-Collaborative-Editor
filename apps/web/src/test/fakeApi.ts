import { vi } from 'vitest'

import type { DocumentSummary, Member, MemberRole, Role, User } from '../api/schemas.ts'

export const OWNER: User = { id: 'u-owner', email: 'olive@example.com', display_name: 'Olive Owner' }
export const FRIEND: User = { id: 'u-friend', email: 'fran@example.com', display_name: 'Fran Friend' }

export interface RecordedCall {
  method: string
  path: string
  body: unknown
  csrfHeader: string | null
}

type Reply = { status: number; body?: unknown; headers?: Record<string, string> }
export const reply = (body: unknown, status = 200, headers: Record<string, string> = {}): Reply => ({
  status,
  body,
  headers,
})
export const apiError = (status: number, code: string, detail: string, extra: Record<string, unknown> = {}): Reply =>
  reply({ code, detail, ...extra }, status)

/**
 * An in-memory stand-in for the Django API, installed as `fetch`.
 *
 * It enforces the same rules the real one does where they matter to the client: every write must
 * carry an X-CSRFToken header that matches the csrftoken cookie, or it is refused with
 * `csrf_failed`. Everything else is plain state that tests set up directly.
 */
export class FakeApi {
  user: User | null = null
  documents = new Map<string, DocumentSummary>()
  members = new Map<string, Member[]>()
  calls: RecordedCall[] = []
  /** Replies queued for specific "METHOD /path" keys, consumed first-in first-out, before the normal handler. */
  private queued = new Map<string, Reply[]>()
  /** Set to make the NEXT call (whatever it is) fail the way a dead network does. */
  failNextWithNetworkError = false
  /** While true, EVERY call fails the way a dead network does (the device is offline). */
  offline = false
  /** While true, every call is answered 502, as the web server's proxy does when the API container is down. */
  proxyDown = false
  /** Make the next request to "METHOD /api/path" fail like a dead network, once. */
  private failures = new Set<string>()

  failOnce(key: string): void {
    this.failures.add(key)
  }

  install(): void {
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => this.handle(input, init))
  }

  /** Make the next request to "METHOD /api/path" answer with `answer`, once. */
  once(key: string, answer: Reply): void {
    this.queued.set(key, [...(this.queued.get(key) ?? []), answer])
  }

  addDocument(partial: Partial<DocumentSummary> & { id: string }): DocumentSummary {
    const document: DocumentSummary = {
      title: 'Untitled document',
      role: 'owner',
      link_access: 'none',
      owner_name: OWNER.display_name,
      created_at: '2026-01-02T03:04:05Z',
      updated_at: '2026-01-02T03:04:05Z',
      ...partial,
    }
    this.documents.set(document.id, document)
    return document
  }

  callsTo(method: string, path: RegExp | string): RecordedCall[] {
    return this.calls.filter(
      (call) => call.method === method && (typeof path === 'string' ? call.path === path : path.test(call.path)),
    )
  }

  private handle(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const method = (init?.method ?? 'GET').toUpperCase()
    // The client under test always calls fetch with a plain string path.
    const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url
    const headers = new Headers(init?.headers)
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined
    const csrfHeader = headers.get('X-CSRFToken')
    this.calls.push({ method, path, body, csrfHeader })

    if (this.offline || this.failNextWithNetworkError || this.failures.delete(`${method} ${path}`)) {
      this.failNextWithNetworkError = false
      return Promise.reject(new TypeError('Failed to fetch'))
    }
    if (this.proxyDown) {
      return Promise.resolve(new Response('<html>502 Bad Gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } }))
    }

    const queued = this.queued.get(`${method} ${path}`)?.shift()
    const answer = queued ?? this.route(method, path, body, csrfHeader)
    return Promise.resolve(
      new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
        status: answer.status,
        headers: { 'Content-Type': 'application/json', ...answer.headers },
      }),
    )
  }

  private route(method: string, path: string, body: unknown, csrfHeader: string | null): Reply {
    if (path === '/api/auth/csrf') {
      document.cookie = 'csrftoken=fresh-csrf-token; path=/'
      return { status: 204 }
    }
    if (method !== 'GET') {
      const cookie = /(?:^|;\s*)csrftoken=([^;]*)/.exec(document.cookie)?.[1]
      if (csrfHeader === null || csrfHeader !== cookie) {
        return apiError(403, 'csrf_failed', 'Your session could not be verified. Reload the page.')
      }
    }

    const b = (body ?? {}) as Record<string, string>
    const doc = /^\/api\/documents\/([^/]+)$/.exec(path)
    const members = /^\/api\/documents\/([^/]+)\/members$/.exec(path)
    const member = /^\/api\/documents\/([^/]+)\/members\/([^/]+)$/.exec(path)
    const ticket = /^\/api\/documents\/([^/]+)\/ticket$/.exec(path)

    if (method === 'GET' && path === '/api/auth/me') return reply({ user: this.user })
    if (method === 'POST' && path === '/api/auth/login') {
      if (b.password !== 'correct horse battery') return apiError(401, 'invalid_credentials', 'That email and password do not match.')
      this.user = b.email === FRIEND.email ? FRIEND : OWNER
      return reply(this.user)
    }
    if (method === 'POST' && path === '/api/auth/register') {
      this.user = { id: 'u-new', email: b.email ?? '', display_name: b.display_name ?? '' }
      return reply(this.user, 201)
    }
    if (method === 'POST' && path === '/api/auth/logout') {
      this.user = null
      return { status: 204 }
    }

    if (method === 'GET' && path === '/api/documents') return reply([...this.documents.values()])
    if (method === 'POST' && path === '/api/documents') {
      const created = this.addDocument({ id: crypto.randomUUID(), title: b.title ?? 'Untitled document' })
      return reply(created, 201)
    }
    if (doc) {
      const found = this.documents.get(doc[1] ?? '')
      if (method === 'GET') return found ? reply(found) : apiError(404, 'not_found', 'That document does not exist.')
      if (method === 'PATCH' && found) {
        const updated = { ...found, ...(b.title === undefined ? {} : { title: b.title }), ...(b.link_access === undefined ? {} : { link_access: b.link_access as DocumentSummary['link_access'] }) }
        this.documents.set(found.id, updated)
        return reply(updated)
      }
      if (method === 'DELETE' && found) {
        this.documents.delete(found.id)
        return { status: 204 }
      }
    }
    if (ticket && method === 'POST') {
      const found = this.documents.get(ticket[1] ?? '')
      return found ? reply({ ticket: `ticket-for-${found.id}`, expires_at: '2026-01-02T03:05:05Z', role: found.role }) : apiError(404, 'not_found', 'That document does not exist.')
    }
    if (members) {
      const id = members[1] ?? ''
      if (method === 'GET') return reply(this.members.get(id) ?? [])
      if (method === 'POST') {
        if (b.email === 'ghost@example.com') return apiError(404, 'user_not_found', 'No account uses that email address yet.')
        const added: Member = { user_id: 'u-added', email: b.email ?? '', display_name: 'Added Person', role: b.role as MemberRole }
        this.members.set(id, [...(this.members.get(id) ?? []), added])
        return reply(added)
      }
    }
    if (member) {
      const id = member[1] ?? ''
      const list = this.members.get(id) ?? []
      const target = list.find((entry) => entry.user_id === member[2])
      if (!target) return apiError(404, 'not_found', 'That person is not on this document.')
      if (method === 'PATCH') {
        const changed = { ...target, role: b.role as MemberRole }
        this.members.set(id, list.map((entry) => (entry === target ? changed : entry)))
        return reply(changed)
      }
      if (method === 'DELETE') {
        this.members.set(id, list.filter((entry) => entry !== target))
        return { status: 204 }
      }
    }

    throw new Error(`FakeApi: no handler for ${method} ${path}`)
  }
}

export const documentOf = (id: string, role: Role, extra: Partial<DocumentSummary> = {}) => ({ id, role, ...extra })
