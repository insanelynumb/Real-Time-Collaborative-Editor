import type { Hocuspocus } from '@hocuspocus/server'
import { z } from 'zod'

import { canUseComments } from './auth/ticket.js'
import type { ConnectionContext } from './context.js'
import { isDocumentId } from './document-id.js'
import type { Logger } from './logger.js'
import { createRedisEvents } from './redis-events.js'

/**
 * COMMENTS, from the sync service's side (ADR 0014).
 *
 * Comments themselves live in Django, behind the REST API, with their own permission checks. The sync
 * service has exactly one job here: when Django says "the comments on document X changed", tell the
 * people who have X open and may read comments, so their browsers reload them without being asked.
 *
 * The message it sends carries NO comment content and no names, only the fact that something changed.
 * So even a bug in the filtering below could not disclose a comment: a browser that gets the message
 * and should not have must still ask the API, which checks its role.
 */

/** The comments on a document changed (a thread or reply was added, edited, resolved or deleted). */
export interface CommentEvent {
  documentId: string
}

/** `'all'` means "we may have missed events": every open document's comments may be stale. */
export type CommentHandler = (event: CommentEvent | 'all') => void

/** Where comment changes come from. An interface so tests can use an in-memory source. */
export interface CommentEvents {
  start(handler: CommentHandler): Promise<void>
  stop(): Promise<void>
}

const messageSchema = z.object({ documentId: z.string().refine(isDocumentId) })

/** Parse a raw Redis message; `undefined` for anything that is not a well-formed event. */
export function parseCommentMessage(raw: string): CommentEvent | undefined {
  try {
    const parsed = messageSchema.safeParse(JSON.parse(raw))
    return parsed.success ? { documentId: parsed.data.documentId } : undefined
  } catch {
    return undefined
  }
}

export function createRedisCommentEvents(options: {
  url: string
  channel: string
  logger: Logger
  connectionName?: string
}): CommentEvents {
  return createRedisEvents<CommentEvent>({
    url: options.url,
    channel: options.channel,
    logger: options.logger,
    connectionName: options.connectionName ?? 'collab-sync-comments',
    label: 'comment events',
    outageEffect: 'people see new comments when they reload them',
    parse: parseCommentMessage,
  })
}

/** What every interested browser is sent. A constant: there is nothing in it to vary or to leak. */
export const COMMENTS_CHANGED = JSON.stringify({ type: 'comments.changed' })

/**
 * May this connection be told that comments changed? Its ROLE comes from the signed ticket, so a
 * client cannot grant itself this. A link visitor has no account, so cannot read or write comments
 * even when the link makes them an editor: they are not told either.
 */
export function mayHearAboutComments(context: ConnectionContext | undefined): boolean {
  return context !== undefined && canUseComments(context.role) && !context.user.id.startsWith('anon:')
}

/**
 * Tell the right connections on this node. Returns how many were told (for the log). A document that is
 * not open here has no one to tell. This node's documents only: every node runs its own subscriber.
 */
export function notifyCommentsChanged(hocuspocus: Hocuspocus, event: CommentEvent | 'all', logger?: Logger): number {
  const documents =
    event === 'all'
      ? [...hocuspocus.documents.values()]
      : [hocuspocus.documents.get(event.documentId)].filter((document) => document !== undefined)

  let told = 0
  for (const document of documents) {
    for (const connection of document.getConnections()) {
      if (!mayHearAboutComments(connection.context as ConnectionContext | undefined)) continue
      try {
        connection.sendStateless(COMMENTS_CHANGED)
        told += 1
      } catch (err) {
        // A connection that is closing. Nobody to tell, and one dead socket must not stop the rest.
        logger?.debug({ err }, 'comment notice not delivered')
      }
    }
  }
  return told
}
