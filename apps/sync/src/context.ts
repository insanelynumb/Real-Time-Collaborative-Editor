import type { Role } from './auth/ticket.js'
import type { TokenBucket } from './limits.js'

/**
 * Data attached to every authenticated connection (`context` in later hooks). All of it comes
 * from the verified ticket or from the server itself, never from the client.
 */
export interface ConnectionContext {
  user: { id: string; name: string }
  role: Role
  /** The ticket's unique id, for correlating a connection with the API request that minted it. */
  ticketId: string
  /** Epoch ms after which this connection is closed so it must re-authenticate. */
  deadlineAt: number
  /** Per-connection message-rate state. */
  flood: { bucket: TokenBucket; tripped: boolean }
}
