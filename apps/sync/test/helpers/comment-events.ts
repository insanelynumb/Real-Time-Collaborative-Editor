import type { CommentEvent, CommentEvents, CommentHandler } from '../../src/comments.js'

/** An in-memory stand-in for the Redis channel, so tests can announce comment changes directly. */
export function createMemoryCommentEvents(): {
  events: CommentEvents
  emit(event: CommentEvent | 'all'): void
} {
  let handler: CommentHandler | undefined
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
