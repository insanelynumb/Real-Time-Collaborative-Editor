/**
 * WebSocket URL of the sync service. Set VITE_SYNC_URL (in the repository's .env for local
 * development, or as a build argument for the container image). Vite inlines it at build
 * time, so it is public by definition: never put a secret in a VITE_ variable.
 */
export const SYNC_URL: string = import.meta.env.VITE_SYNC_URL ?? 'ws://localhost:1234'

/**
 * The address a connection to one document uses: the service's URL plus `/<document id>`.
 *
 * The path is the ROUTING KEY (ADR 0015). The router sends every connection whose path is the same
 * to the same sync node, so everyone editing a document meets in one place. The sync service also
 * checks that the path names the document being opened, so the path cannot be used to park a
 * different document on the wrong node.
 */
export function syncUrlFor(documentId: string): string {
  return `${SYNC_URL.replace(/\/+$/, '')}/${encodeURIComponent(documentId)}`
}
