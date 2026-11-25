import type { IncomingMessage, ServerResponse } from 'node:http'

export interface HealthState {
  /** True once shutdown has begun: readiness fails so load balancers stop sending new traffic. */
  draining: boolean
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers })
  res.end(JSON.stringify(body))
}

/**
 * Plain-HTTP routes served on the same port as the WebSocket endpoint.
 * Everything that is not a known route is a 404.
 *  - /healthz  liveness: the process is up (never depends on anything else).
 *  - /readyz   readiness: able to take new connections (fails while draining).
 */
export function handleHttp(req: IncomingMessage, res: ServerResponse, state: HealthState): void {
  const path = (req.url ?? '/').split('?')[0]

  if (path !== '/healthz' && path !== '/readyz') {
    send(res, 404, { error: 'not found' })
    return
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    send(res, 405, { error: 'method not allowed' }, { Allow: 'GET, HEAD' })
    return
  }

  if (path === '/readyz' && state.draining) {
    send(res, 503, { status: 'draining' })
    return
  }

  send(res, 200, { status: 'ok' })
}
