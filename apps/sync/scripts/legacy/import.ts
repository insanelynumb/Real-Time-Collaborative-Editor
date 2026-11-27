import { DatabaseSync } from 'node:sqlite'

import { COLLAB_FIELD, createEditorExtensions } from '@collab/editor-schema'
import { TiptapTransformer } from '@hocuspocus/transformer'
import * as Y from 'yjs'

import type { DocumentStore } from '../../src/db/document-store.js'
import { isDocumentId } from '../../src/document-id.js'
import { quillHtmlToDoc } from './convert.js'

/** One legacy "room": its name (the URL segment) and the HTML of its LATEST saved snapshot. */
export interface LegacyRoom {
  name: string
  html: string | null
  snapshots: number
}

/** Read every room from the legacy Django SQLite database (read-only). */
export function readLegacyRooms(sqlitePath: string): LegacyRoom[] {
  const db = new DatabaseSync(sqlitePath, { readOnly: true })
  try {
    // The legacy app saved a NEW row for every message and read `.last()` (highest id), so the
    // current content of a room is the row with the highest id.
    const rows = db
      .prepare(
        `SELECT g.name AS name,
                (SELECT content FROM documents_document d WHERE d.group_id = g.id ORDER BY d.id DESC LIMIT 1) AS html,
                (SELECT COUNT(*) FROM documents_document d WHERE d.group_id = g.id) AS snapshots
           FROM documents_group g
          ORDER BY g.id`,
      )
      .all()
    return rows.map((row) => ({
      name: String(row.name),
      html: row.html === null || row.html === undefined ? null : String(row.html),
      snapshots: Number(row.snapshots),
    }))
  } finally {
    db.close()
  }
}

export type Outcome = 'imported' | 'would-import' | 'skipped' | 'failed'

export interface ImportResult {
  room: string
  outcome: Outcome
  reason?: string
}

/**
 * Import rooms into the document store.
 *
 * NEVER touches a document that already exists. Saves are merge-safe, so "re-importing" onto an
 * existing document would UNION the old content into it and duplicate text. Skipping is the
 * only safe answer; to re-import, delete the row first.
 */
export async function importRooms(
  rooms: LegacyRoom[],
  store: DocumentStore,
  { dryRun = false }: { dryRun?: boolean } = {},
): Promise<ImportResult[]> {
  const results: ImportResult[] = []

  for (const room of rooms) {
    const skip = (reason: string) => results.push({ room: room.name, outcome: 'skipped', reason })

    if (!isDocumentId(room.name)) {
      // The legacy app accepted ANY string as a room, including browser requests like /favicon.ico.
      skip('name is not a canonical lowercase UUID')
      continue
    }
    if (room.html === null || room.html.trim() === '') {
      skip('no saved content')
      continue
    }

    try {
      if ((await store.load(room.name)) !== null) {
        skip('already exists in the new database (never overwritten)')
        continue
      }

      const doc = quillHtmlToDoc(room.html)
      if (dryRun) {
        results.push({ room: room.name, outcome: 'would-import' })
        continue
      }

      const ydoc = TiptapTransformer.toYdoc(doc, COLLAB_FIELD, createEditorExtensions())
      await store.save(room.name, Y.encodeStateAsUpdate(ydoc))
      results.push({ room: room.name, outcome: 'imported' })
    } catch (error) {
      results.push({ room: room.name, outcome: 'failed', reason: error instanceof Error ? error.message : String(error) })
    }
  }

  return results
}
