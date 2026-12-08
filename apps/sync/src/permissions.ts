import { z } from 'zod'

import { isDocumentId } from './document-id.js'
import type { Logger } from './logger.js'
import { createRedisEvents } from './redis-events.js'

/** Someone's access to a document changed. `userId: null` means everyone on the document. */
export interface PermissionEvent {
  documentId: string
  userId: string | null
}

/** `'all'` means "we may have missed events: treat every connection as stale". */
export type PermissionHandler = (event: PermissionEvent | 'all') => void

/** Where permission changes come from. An interface so tests can use an in-memory source. */
export interface PermissionEvents {
  start(handler: PermissionHandler): Promise<void>
  stop(): Promise<void>
}

const messageSchema = z.object({
  documentId: z.string().refine(isDocumentId),
  userId: z.string().min(1).max(200).nullable(),
})

/** Parse a raw Redis message; `undefined` for anything that is not a well-formed event. */
export function parsePermissionMessage(raw: string): PermissionEvent | undefined {
  try {
    const parsed = messageSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

export function createRedisPermissionEvents(options: {
  url: string
  channel: string
  logger: Logger
  /** Shows up in `CLIENT LIST`, which makes this connection easy to find when debugging Redis. */
  connectionName?: string
}): PermissionEvents {
  return createRedisEvents<PermissionEvent>({
    url: options.url,
    channel: options.channel,
    logger: options.logger,
    connectionName: options.connectionName ?? 'collab-sync-permissions',
    label: 'permission events',
    outageEffect: 'access changes apply at the next connection refresh',
    parse: parsePermissionMessage,
  })
}
