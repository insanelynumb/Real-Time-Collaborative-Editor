import { createHash } from 'node:crypto'

import type { QueryResult, QueryResultRow } from 'pg'

import { assertDocumentId } from '../document-id.js'

/**
 * The SQL behind version history (migration 0002). Everything takes a `Queryable` so the same code
 * runs on a pooled connection (the version protocol) and inside the save transaction (automatic
 * snapshots, which must be atomic with the save). Every query is scoped by document id, so a
 * version id from one document can never reach another document's history.
 */

export type VersionKind = 'auto' | 'named' | 'before-restore'

export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<R>>
}

export interface VersionMeta {
  id: string
  kind: VersionKind
  label: string | null
  /** When the CONTENT was the document's state. */
  capturedAt: Date
  /** Who saved it. `null` for the server's own snapshots. */
  createdBy: { id: string; name: string } | null
  bytes: number
}

export interface NewVersion {
  documentId: string
  kind: VersionKind
  label?: string
  state: Uint8Array
  capturedAt: Date
  createdBy?: { id: string; name: string }
}

interface VersionRow extends QueryResultRow {
  id: string
  kind: VersionKind
  label: string | null
  captured_at: Date
  created_by_id: string | null
  created_by_name: string | null
  bytes: number
}

const META_COLUMNS = 'id, kind, label, captured_at, created_by_id, created_by_name, bytes'

function toMeta(row: VersionRow): VersionMeta {
  return {
    id: row.id,
    kind: row.kind,
    label: row.label,
    capturedAt: row.captured_at,
    createdBy:
      row.created_by_id !== null && row.created_by_name !== null
        ? { id: row.created_by_id, name: row.created_by_name }
        : null,
    bytes: row.bytes,
  }
}

export function hashState(state: Uint8Array): Buffer {
  return createHash('sha256').update(state).digest()
}

export interface AutoSnapshotInput {
  now: Date
  /** 0 or less switches automatic snapshots off. */
  intervalMs: number
  /** When the document first reached the database: the baseline until it has any version. */
  documentCreatedAt: Date
  /** When the newest version (of any kind) was inserted. */
  lastVersionCreatedAt: Date | null
  /** The state in question is already somewhere in the history. */
  alreadyInHistory: boolean
}

/**
 * Should the state that is about to be replaced by a save be kept as an automatic version?
 *
 * Yes if it is not already in the history, and at least `intervalMs` has passed since the history
 * was last added to (or, for a document with no history, since the document was created). That is
 * all: no notion of "editing sessions", which would need extra bookkeeping on every save.
 *
 * It is the state being REPLACED that is kept, not the new one. The state right before a destructive
 * edit is the one worth going back to; snapshotting the state after a save would keep the damage.
 */
export function decideAutoSnapshot(input: AutoSnapshotInput): boolean {
  if (input.intervalMs <= 0 || input.alreadyInHistory) return false
  const baseline = input.lastVersionCreatedAt ?? input.documentCreatedAt
  return input.now.getTime() - baseline.getTime() >= input.intervalMs
}

export async function insertVersion(db: Queryable, version: NewVersion): Promise<VersionMeta> {
  assertDocumentId(version.documentId)
  const { rows } = await db.query<VersionRow>(
    `INSERT INTO document_versions
       (document_id, kind, label, state, state_hash, bytes, created_by_id, created_by_name, captured_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING ${META_COLUMNS}`,
    [
      version.documentId,
      version.kind,
      version.label ?? null,
      Buffer.from(version.state),
      hashState(version.state),
      version.state.byteLength,
      version.createdBy?.id ?? null,
      version.createdBy?.name ?? null,
      version.capturedAt,
    ],
  )
  const row = rows[0]
  if (!row) throw new Error('inserting a version returned no row')
  return toMeta(row)
}

/** Newest first. Never returns the saved bytes: a list must stay cheap however large the documents are. */
export async function listVersions(db: Queryable, documentId: string, limit: number): Promise<VersionMeta[]> {
  assertDocumentId(documentId)
  const { rows } = await db.query<VersionRow>(
    `SELECT ${META_COLUMNS} FROM document_versions
      WHERE document_id = $1
      ORDER BY captured_at DESC, created_at DESC
      LIMIT $2`,
    [documentId, limit],
  )
  return rows.map(toMeta)
}

export async function getVersion(
  db: Queryable,
  documentId: string,
  versionId: string,
): Promise<{ meta: VersionMeta; state: Uint8Array } | null> {
  assertDocumentId(documentId)
  const { rows } = await db.query<VersionRow & { state: Buffer }>(
    `SELECT ${META_COLUMNS}, state FROM document_versions WHERE document_id = $1 AND id = $2`,
    [documentId, versionId],
  )
  const row = rows[0]
  if (!row) return null
  return { meta: toMeta(row), state: new Uint8Array(row.state.buffer, row.state.byteOffset, row.state.byteLength) }
}

export async function deleteVersion(db: Queryable, documentId: string, versionId: string): Promise<boolean> {
  assertDocumentId(documentId)
  const { rowCount } = await db.query('DELETE FROM document_versions WHERE document_id = $1 AND id = $2', [
    documentId,
    versionId,
  ])
  return (rowCount ?? 0) > 0
}

export async function countVersions(db: Queryable, documentId: string, kind: VersionKind): Promise<number> {
  assertDocumentId(documentId)
  const { rows } = await db.query<{ count: string }>(
    'SELECT count(*) AS count FROM document_versions WHERE document_id = $1 AND kind = $2',
    [documentId, kind],
  )
  return Number(rows[0]?.count ?? 0)
}

/** Keep only the newest `keep` versions of one kind. */
export async function pruneVersions(db: Queryable, documentId: string, kind: VersionKind, keep: number): Promise<void> {
  assertDocumentId(documentId)
  await db.query(
    `DELETE FROM document_versions
      WHERE document_id = $1 AND kind = $2
        AND id NOT IN (
          SELECT id FROM document_versions
           WHERE document_id = $1 AND kind = $2
           ORDER BY captured_at DESC, created_at DESC
           LIMIT $3
        )`,
    [documentId, kind, keep],
  )
}

/** What the automatic-snapshot decision needs to know about the history, in one query. */
export async function historySummary(
  db: Queryable,
  documentId: string,
  stateHash: Buffer,
): Promise<{ lastVersionCreatedAt: Date | null; alreadyInHistory: boolean }> {
  assertDocumentId(documentId)
  const { rows } = await db.query<{ last: Date | null; same: boolean | null }>(
    `SELECT max(created_at) AS last, coalesce(bool_or(state_hash = $2), false) AS same
       FROM document_versions WHERE document_id = $1`,
    [documentId, stateHash],
  )
  return { lastVersionCreatedAt: rows[0]?.last ?? null, alreadyInHistory: rows[0]?.same === true }
}
