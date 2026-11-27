import type { IncomingMessage, ServerResponse } from 'node:http'

export interface HealthState {
  /** True once shutdown has begun: readiness fails so load balancers stop sending new traffic. */
  draining: boolean
}

export interface HealthDeps {
  state: HealthState
  /** Rejects if the database is unreachable or the schema is missing. */
  checkDatabase: () => Promise<void>
}

function send(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...headers,
  })
  res.end(JSON.stringify(body))
}

/**
 * Plain-HTTP routes served on the same port as the WebSocket endpoint.
 * Everything that is not a known route is a 404.
 *  - /healthz  liveness: the process is up. Depends on NOTHING else, so a database
 *              outage never makes an orchestrator restart a healthy process.
 *  - /readyz   readiness: able to serve. Fails while draining or if the database is
 *              unreachable / not migrated.
 */
export async function handleHttp(
  req: IncomingMessage,
  res: ServerResponse,
  deps: HealthDeps,
): Promise<void> {
  const path = (req.url ?? '/').split('?')[0]

  if (path !== '/healthz' && path !== '/readyz') {
    send(res, 404, { error: 'not found' })
    return
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    send(res, 405, { error: 'method not allowed' }, { Allow: 'GET, HEAD' })
    return
  }

  if (path === '/healthz') {
    send(res, 200, { status: 'ok' })
    return
  }

  if (deps.state.draining) {
    send(res, 503, { status: 'draining' })
    return
  }

  try {
    await deps.checkDatabase()
    send(res, 200, { status: 'ok', checks: { database: 'ok' } })
  } catch {
    // The caller logs the underlying error; the response never leaks details.
    send(res, 503, { status: 'unavailable', checks: { database: 'fail' } })
  }
}
