import { createHash } from 'node:crypto'

import type { QueryResult, QueryResultRow } from 'pg'

import { assertDocumentId } from '../document-id.js'
import { asV1, asV2, isStateFormat, type StateFormat } from './state-codec.js'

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
  /** The saved bytes, in `format`. */
  state: Uint8Array
  /** Which Yjs encoding `state` is in. Default 1, which is what every row written before format 2 existed holds. */
  format?: StateFormat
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

/**
 * The identity of a state, for "is this exact state already in the history?".
 *
 * It is the hash of the state in its FORMAT 2 form, whatever format it is stored in, so the same
 * document written down as format 1 or as format 2 has one identity. (Hashing the stored bytes would
 * make a version saved before format 2 existed look different from the same document stored after.)
 */
export function hashState(state: Uint8Array, format: StateFormat = 1): Buffer {
  let canonical = state
  try {
    canonical = asV2({ bytes: state, format })
  } catch {
    // Not a valid Yjs update (a damaged version): it can have no canonical form, so it is identified
    // by its bytes. Hashing must never fail, or a damaged state could not even be recorded as damaged.
  }
  return createHash('sha256').update(canonical).digest()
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
       (document_id, kind, label, state, format, state_hash, bytes, created_by_id, created_by_name, captured_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING ${META_COLUMNS}`,
    [
      version.documentId,
      version.kind,
      version.label ?? null,
      Buffer.from(version.state),
      version.format ?? 1,
      hashState(version.state, version.format ?? 1),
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

/**
 * One version, with its state as a FORMAT 1 update whatever it is stored as: callers (the preview, the
 * restore) never have to know that a second storage format exists.
 */
export async function getVersion(
  db: Queryable,
  documentId: string,
  versionId: string,
): Promise<{ meta: VersionMeta; state: Uint8Array } | null> {
  assertDocumentId(documentId)
  const { rows } = await db.query<VersionRow & { state: Buffer; format: number }>(
    `SELECT ${META_COLUMNS}, state, format FROM document_versions WHERE document_id = $1 AND id = $2`,
    [documentId, versionId],
  )
  const row = rows[0]
  if (!row) return null
  if (!isStateFormat(row.format)) throw new Error(`version ${versionId} has an unknown state format (${row.format})`)
  const bytes = new Uint8Array(row.state.buffer, row.state.byteOffset, row.state.byteLength)
  return { meta: toMeta(row), state: asV1({ bytes, format: row.format }) }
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
