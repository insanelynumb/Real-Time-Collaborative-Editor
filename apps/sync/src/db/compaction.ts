import { createHash } from 'node:crypto'

import type { Logger } from '../logger.js'
import type { Pool } from './pool.js'
import { convertState, describeSameDocument, isStateFormat, type EncodedState, type StateFormat } from './state-codec.js'
import { hashState } from './version-store.js'

/**
 * COMPACTION (ADR 0016): rewrite stored states in the denser format, safely.
 *
 * A save already keeps a stored state close to the size of the live document (the live copy goes first in
 * the merge, so its garbage-collected form wins), so there is nothing left to gain by re-merging. What
 * is left is the ENCODING: the same document written in Yjs format 2 is 23% to 59% smaller. Rows are
 * converted lazily as people edit them, and this job converts the rest (documents nobody has opened since
 * the upgrade, and version history, which is where most of the bytes are).
 *
 * It never trusts itself. For every row, in this order:
 *   1. convert the bytes,
 *   2. PROVE the result is the same document (describeSameDocument: same state vector, same content),
 *   3. replace the row only if it is STILL exactly the bytes that were read (a compare-and-swap on the
 *      hash of the stored bytes), so a save that lands in between is never overwritten by an older copy.
 * Anything that fails a step is left as it was and counted. One bad row never stops the run.
 *
 * It does not touch `updated_at`: that is when the document was last EDITED, and automatic versions are
 * timed from it. Converting is not an edit.
 */

export interface Tally {
  /** Rows not yet in the target format that were looked at. */
  examined: number
  /** Rows rewritten (in a dry run: rows that would be). */
  converted: number
  /** Left alone: the target format would not have made them smaller (format 2 only; tiny documents). */
  notSmaller: number
  /** Left alone: someone saved the document while it was being converted. The next run will get them. */
  changedMeanwhile: number
  /** Left alone: the converted copy could not be proven to be the same document. This should always be 0. */
  failedVerification: number
  /** Total size of the rows that were converted, before and after. */
  bytesBefore: number
  bytesAfter: number
}

export interface CompactionReport {
  target: StateFormat
  dryRun: boolean
  documents: Tally
  versions: Tally
}

export interface CompactionOptions {
  /** The format to convert to. Default 2. Use 1 to undo a conversion (a rollback). */
  target?: StateFormat
  /** Rows read at a time. Default 100. */
  batchSize?: number
  /** Look and count, change nothing. */
  dryRun?: boolean
  logger?: Logger
  /** A seam for tests: runs after a row has been proven and before it is replaced. */
  beforeReplace?: (table: 'document_state' | 'document_versions', id: string) => Promise<void>
  /** A seam for tests: replaces the converter, to prove that a WRONG conversion is refused. */
  convert?: (state: EncodedState, to: StateFormat) => EncodedState
}

const emptyTally = (): Tally => ({
  examined: 0,
  converted: 0,
  notSmaller: 0,
  changedMeanwhile: 0,
  failedVerification: 0,
  bytesBefore: 0,
  bytesAfter: 0,
})

const sha256 = (bytes: Uint8Array): Buffer => createHash('sha256').update(bytes).digest()
const view = (buffer: Buffer): Uint8Array => new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)

type Outcome = { kind: 'convert'; bytes: Uint8Array } | { kind: 'not-smaller' } | { kind: 'unverified' }

function convertAndProve(
  bytes: Uint8Array,
  from: StateFormat,
  to: StateFormat,
  convert: (state: EncodedState, to: StateFormat) => EncodedState,
): Outcome {
  let converted
  try {
    converted = convert({ bytes, format: from }, to)
  } catch {
    return { kind: 'unverified' } // the stored bytes are not a valid Yjs update at all
  }
  if (!describeSameDocument({ bytes, format: from }, converted)) return { kind: 'unverified' }
  if (to === 2 && converted.bytes.byteLength >= bytes.byteLength) return { kind: 'not-smaller' }
  return { kind: 'convert', bytes: converted.bytes }
}

interface Row {
  id: string
  state: Buffer
  format: number
}

export async function compactStates(pool: Pool, options: CompactionOptions = {}): Promise<CompactionReport> {
  const target = options.target ?? 2
  const batchSize = options.batchSize ?? 100
  const dryRun = options.dryRun ?? false
  const report: CompactionReport = { target, dryRun, documents: emptyTally(), versions: emptyTally() }

  const tables = [
    { name: 'document_state' as const, key: 'document_id', tally: report.documents },
    { name: 'document_versions' as const, key: 'id', tally: report.versions },
  ]

  for (const table of tables) {
    let after = '00000000-0000-0000-0000-000000000000'
    for (;;) {
      const { rows } = await pool.query<Row>(
        `SELECT ${table.key}::text AS id, state, format FROM ${table.name}
          WHERE format <> $1 AND ${table.key} > $2::uuid
          ORDER BY ${table.key} LIMIT $3`,
        [target, after, batchSize],
      )
      if (rows.length === 0) break

      for (const row of rows) {
        after = row.id
        table.tally.examined += 1
        if (!isStateFormat(row.format)) {
          table.tally.failedVerification += 1
          options.logger?.error({ table: table.name, id: row.id, format: row.format }, 'compaction: unknown format, row left alone')
          continue
        }
        const original = view(row.state)
        const outcome = convertAndProve(original, row.format, target, options.convert ?? convertState)

        if (outcome.kind === 'unverified') {
          table.tally.failedVerification += 1
          options.logger?.error({ table: table.name, id: row.id }, 'compaction: the converted copy could not be proven identical, row left alone')
          continue
        }
        if (outcome.kind === 'not-smaller') {
          table.tally.notSmaller += 1
          continue
        }
        if (dryRun) {
          table.tally.converted += 1
          table.tally.bytesBefore += original.byteLength
          table.tally.bytesAfter += outcome.bytes.byteLength
          continue
        }

        await options.beforeReplace?.(table.name, row.id)

        // Replace only if the row is STILL what was read: same format, same bytes. Zero rows updated means
        // someone saved it meanwhile, and their newer state must win.
        const result =
          table.name === 'document_state'
            ? await pool.query('UPDATE document_state SET state = $3, format = $4 WHERE document_id = $1 AND format = $2 AND sha256(state) = $5', [
                row.id,
                row.format,
                Buffer.from(outcome.bytes),
                target,
                sha256(original),
              ])
            : await pool.query(
                // The hash is recomputed in the canonical form, which also repairs versions hashed before
                // the canonical form existed (they were a hash of the format 1 bytes).
                'UPDATE document_versions SET state = $3, format = $4, bytes = $6, state_hash = $7 WHERE id = $1 AND format = $2 AND sha256(state) = $5',
                [row.id, row.format, Buffer.from(outcome.bytes), target, sha256(original), outcome.bytes.byteLength, hashState(outcome.bytes, target)],
              )

        if ((result.rowCount ?? 0) === 1) {
          table.tally.converted += 1
          table.tally.bytesBefore += original.byteLength
          table.tally.bytesAfter += outcome.bytes.byteLength
        } else {
          table.tally.changedMeanwhile += 1
        }
      }
      options.logger?.info({ table: table.name, examined: table.tally.examined, converted: table.tally.converted }, 'compaction progress')
    }
  }
  return report
}

/** "12.3 MB" / "480 KB" / "37 B". */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

/** A short, plain description of a report, for the command line. */
export function describeReport(report: CompactionReport): string {
  const line = (label: string, t: Tally): string => {
    const change = t.bytesBefore === 0 ? 0 : Math.round(100 * (1 - t.bytesAfter / t.bytesBefore))
    const size = change >= 0 ? `${change}% smaller` : `${-change}% larger`
    const saved = t.bytesBefore === 0 ? '' : `, ${formatBytes(t.bytesBefore)} -> ${formatBytes(t.bytesAfter)} (${size})`
    const extras = [
      t.notSmaller > 0 ? `${t.notSmaller} not smaller` : '',
      t.changedMeanwhile > 0 ? `${t.changedMeanwhile} changed meanwhile (run again)` : '',
      t.failedVerification > 0 ? `${t.failedVerification} FAILED VERIFICATION` : '',
    ].filter((part) => part !== '')
    return `  ${label}: ${t.examined} examined, ${t.converted} ${report.dryRun ? 'would be converted' : 'converted'}${saved}${extras.length > 0 ? `; ${extras.join(', ')}` : ''}`
  }
  return [
    `${report.dryRun ? 'Dry run: nothing was changed. ' : ''}Converting to format ${report.target}:`,
    line('documents', report.documents),
    line('versions ', report.versions),
  ].join('\n')
}
