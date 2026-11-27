import * as Y from 'yjs'

import { assertDocumentId } from '../document-id.js'
import type { Pool } from './pool.js'

export interface DocumentStore {
  /** The stored state, or `null` if the document has never been saved. */
  load(documentId: string): Promise<Uint8Array | null>
  /**
   * Persist a document's state. `state` is a full Yjs update (`Y.encodeStateAsUpdate`).
   * Saving is MERGE-SAFE: it can never lose data that is already stored.
   */
  save(documentId: string, state: Uint8Array): Promise<void>
}

export function createDocumentStore(pool: Pool): DocumentStore {
  return {
    async load(documentId) {
      assertDocumentId(documentId)
      const { rows } = await pool.query<{ state: Buffer }>(
        'SELECT state FROM document_state WHERE document_id = $1',
        [documentId],
      )
      const state = rows[0]?.state
      if (!state) return null

      // Return exactly the type the interface promises: a plain Uint8Array (a zero-copy view),
      // not a Buffer. In a normal Node process a Buffer IS a Uint8Array, but Hocuspocus decides
      // what an onLoadDocument result is with `instanceof Uint8Array`, and a value that fails
      // that check (any other JavaScript realm, such as a jsdom test environment) is silently
      // ignored, so the document would open EMPTY. Never hand it an ambiguous type.
      return new Uint8Array(state.buffer, state.byteOffset, state.byteLength)
    },

    async save(documentId, state) {
      assertDocumentId(documentId)
      const client = await pool.connect()
      try {
        await client.query('BEGIN')

        // First write for this document: a plain insert. ON CONFLICT DO NOTHING (rather
        // than a pre-check) keeps this race-free if two writers create it at once.
        const inserted = await client.query(
          'INSERT INTO document_state (document_id, state) VALUES ($1, $2) ON CONFLICT (document_id) DO NOTHING',
          [documentId, Buffer.from(state)],
        )

        if (inserted.rowCount === 0) {
          // Already exists. Lock the row so concurrent savers are serialised, then merge
          // instead of overwrite so a stale writer (for example a second node that has not
          // seen the latest edits yet) can never erase data that is already stored.
          const { rows } = await client.query<{ state: Buffer }>(
            'SELECT state FROM document_state WHERE document_id = $1 FOR UPDATE',
            [documentId],
          )
          const existing = rows[0]?.state

          // ORDER MATTERS FOR SIZE: where updates overlap, the FIRST argument wins. The
          // incoming state comes from a live document that has already garbage-collected
          // deleted content; putting it first keeps it small. Reversed, the stored copy's
          // dead content would be resurrected and the document would only ever grow.
          const merged = existing ? Y.mergeUpdates([state, existing]) : state

          await client.query(
            'UPDATE document_state SET state = $2, updated_at = now() WHERE document_id = $1',
            [documentId, Buffer.from(merged)],
          )
        }

        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
      }
    },
  }
}

/** Readiness probe: the database answers AND the schema has been migrated. */
export async function checkDatabase(pool: Pool): Promise<void> {
  await pool.query('SELECT 1 FROM document_state LIMIT 1')
}
