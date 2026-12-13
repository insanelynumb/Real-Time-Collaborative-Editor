import type { IncomingMessage } from 'node:http'
import { isIP } from 'node:net'

/**
 * Cross-site WebSocket hijacking: a WebSocket handshake is NOT subject to the browser's
 * same-origin policy, so any web page can open one to us. The only thing that says which page
 * did is the `Origin` header, which browsers set and page scripts cannot change. We accept only
 * origins we were configured with, and refuse a missing one: browsers always send it, so its
 * absence means "not a browser", which this service does not serve.
 */
export function isAllowedOrigin(
  origin: string | string[] | undefined,
  allowed: ReadonlySet<string>,
): boolean {
  if (typeof origin !== 'string') return false // absent, or sent more than once
  return allowed.has(origin)
}

export type DocumentPath = { kind: 'none' } | { kind: 'invalid' } | { kind: 'document'; id: string }

/**
 * The document a WebSocket handshake's URL path names: `/<id>` (one segment; a trailing slash is
 * tolerated). `none` means the path says nothing (`/`), and `invalid` means it says something we
 * will not route (several segments, or a path that cannot be parsed).
 *
 * Behind the router the path is the ROUTING KEY: it decides which node the connection reaches. The
 * connection also names a document in its first message. The two must agree, or someone could open a
 * socket routed for document A and use it to load document B onto A's node.
 */
export function documentIdInPath(url: string | undefined): DocumentPath {
  if (url === undefined) return { kind: 'none' }
  let pathname: string
  try {
    pathname = new URL(url, 'http://placeholder.invalid').pathname
  } catch {
    return { kind: 'invalid' }
  }
  const trimmed = pathname.replace(/^\/+|\/+$/g, '')
  if (trimmed === '') return { kind: 'none' }
  return trimmed.includes('/') ? { kind: 'invalid' } : { kind: 'document', id: trimmed }
}

/**
 * The address of whoever opened this connection.
 *
 * `X-Forwarded-For` is just a header: any client can send one. It may only be believed for the
 * hops OUR proxies added. `trustedProxyCount` is how many of those there are, and we read that
 * many entries from the RIGHT of the header: the right-most entry was appended by the proxy
 * closest to us and cannot be forged by the client. With 0 trusted proxies the header is ignored.
 */
export function clientAddress(request: IncomingMessage, trustedProxyCount: number): string {
  const remote = request.socket.remoteAddress ?? 'unknown'
  if (trustedProxyCount <= 0) return remote

  const header = request.headers['x-forwarded-for']
  const raw = Array.isArray(header) ? header.join(',') : (header ?? '')
  const parts = raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '')
  const candidate = parts[parts.length - trustedProxyCount]
  return candidate !== undefined && isIP(candidate) !== 0 ? candidate.toLowerCase() : remote
}
