import type { PermissionEvent, PermissionEvents, PermissionHandler } from '../../src/permissions.js'

/** An in-memory stand-in for the Redis channel, so tests can announce permission changes directly. */
export function createMemoryPermissionEvents(): {
  events: PermissionEvents
  emit(event: PermissionEvent | 'all'): void
} {
  let handler: PermissionHandler | undefined
  return {
    events: {
      start(next) {
        handler = next
        return Promise.resolve()
      },
      stop() {
        handler = undefined
        return Promise.resolve()
      },
    },
    emit(event) {
      handler?.(event)
    },
  }
}
