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
  /** Per-connection message-rate and byte-rate state. */
  flood: { bucket: TokenBucket; bytes: TokenBucket; tripped: boolean }
  /**
   * How this person appears to others (see presence.ts). `name` and `id` come from the signed
   * ticket; `color` is chosen when the connection first publishes presence, because it depends on
   * which colours the other people in the document already have.
   */
  presence: { id: string; name: string; color: string | undefined; warned: boolean }
  /** Version-history requests (see versions.ts). Separate from `flood`, which counts every message. */
  versions: { bucket: TokenBucket }
}
