import type { Document } from '@hocuspocus/server'

import type { Logger } from './logger.js'

export interface UnsavedOptions {
  baseMs: number
  maxMs: number
  /** Try to store the document now. Resolves if it was stored; rejects if not. */
  save: (documentName: string, document: Document) => Promise<void>
  /** Called after a retry succeeds, so the document can be released if nobody is connected. */
  recovered: (documentName: string, document: Document) => void | Promise<void>
  logger: Logger
  /** Overridable so tests can control randomness. */
  random?: () => number
}

/**
 * Documents whose last save FAILED, and so hold changes that exist nowhere else.
 *
 * Hocuspocus keeps such a document in memory after a failed save, but it never tries again until
 * the document next changes, and if every client then leaves it unloads the document WITHOUT
 * saving, so edits made during a database outage are lost (reproduced by failed-save.test.ts).
 * This class closes that gap:
 *
 *   1. it remembers the document and retries by itself, with exponential backoff and jitter;
 *   2. while it is remembered, the server vetoes unloading it (`beforeUnloadDocument`);
 *   3. once a save succeeds it forgets the document and lets it be released;
 *   4. at shutdown it makes one last attempt for everything still unsaved.
 */
export class UnsavedDocuments {
  private readonly entries = new Map<string, { document: Document; attempts: number; timer: NodeJS.Timeout | undefined }>()
  private stopped = false

  constructor(private readonly options: UnsavedOptions) {}

  /** Is this document holding changes that are not saved? (After shutdown begins, nothing is: unloading must proceed.) */
  has(documentName: string): boolean {
    return !this.stopped && this.entries.has(documentName)
  }

  get size(): number {
    return this.entries.size
  }

  /** A save failed: hold on to the document and keep trying. */
  failed(documentName: string, document: Document): void {
    if (this.stopped) return
    const existing = this.entries.get(documentName)
    if (existing) {
      existing.document = document
      return // a retry is already scheduled (or running)
    }
    this.entries.set(documentName, { document, attempts: 0, timer: undefined })
    this.schedule(documentName)
  }

  /** A save succeeded (by any route): the document is no longer at risk. */
  saved(documentName: string): void {
    const entry = this.entries.get(documentName)
    if (!entry) return
    clearTimeout(entry.timer)
    this.entries.delete(documentName)
  }

  /**
   * Shutdown: stop retrying, make one last attempt for each document still unsaved, and release
   * the hold so the server can unload everything. Returns the documents that could NOT be saved.
   */
  async flushAndRelease(): Promise<string[]> {
    this.stopped = true
    const pending = [...this.entries]
    for (const [, entry] of pending) clearTimeout(entry.timer)
    this.entries.clear()

    const results = await Promise.allSettled(pending.map(([name, entry]) => this.options.save(name, entry.document)))
    const lost = pending.filter((_, index) => results[index]?.status === 'rejected').map(([name]) => name)
    if (lost.length > 0) {
      this.options.logger.error(
        { documents: lost },
        'shutting down with unsaved documents: changes since their last successful save survive only in connected browsers',
      )
    }
    return lost
  }

  private schedule(documentName: string): void {
    const entry = this.entries.get(documentName)
    if (!entry) return
    const { baseMs, maxMs, random = Math.random } = this.options
    // Exponential backoff capped at maxMs, with +/-25% jitter so documents do not all retry in step.
    const delay = Math.min(maxMs, baseMs * 2 ** entry.attempts) * (0.75 + random() * 0.5)
    entry.timer = setTimeout(() => void this.retry(documentName), delay)
    entry.timer.unref()
  }

  private async retry(documentName: string): Promise<void> {
    const entry = this.entries.get(documentName)
    if (!entry || this.stopped) return
    entry.timer = undefined
    try {
      await this.options.save(documentName, entry.document)
    } catch (err) {
      entry.attempts += 1
      this.options.logger.warn(
        { err, documentName, attempt: entry.attempts },
        'retry of a failed save did not succeed; the document stays in memory',
      )
      this.schedule(documentName)
      return
    }
    // Only forget it if nothing changed the entry meanwhile (a newer failure keeps it).
    if (this.entries.get(documentName) === entry) this.entries.delete(documentName)
    this.options.logger.info({ documentName }, 'unsaved document finally saved')
    await this.options.recovered(documentName, entry.document)
  }
}
