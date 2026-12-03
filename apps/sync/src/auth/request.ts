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
