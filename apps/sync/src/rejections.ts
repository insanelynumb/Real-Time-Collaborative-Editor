import type { CloseEvent } from '@hocuspocus/common'

/**
 * A rejection value Hocuspocus understands:
 *  - `reason` is delivered to the client (its `onAuthenticationFailed({ reason })`).
 *  - The message is deliberately EMPTY. Hocuspocus logs a rejected hook only when
 *    `error.message` is truthy, so this avoids a stack trace on every rejected
 *    connection, which would be both noisy and an easy way to flood the logs.
 */
export class ConnectionRejected extends Error {
  readonly code: number
  readonly reason: string

  constructor(event: CloseEvent) {
    super('')
    this.name = 'ConnectionRejected'
    this.code = event.code
    this.reason = event.reason
  }
}
