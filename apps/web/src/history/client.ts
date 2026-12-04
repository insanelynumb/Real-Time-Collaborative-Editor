import type { JSONContent } from '@tiptap/core'

import {
  asContent,
  parseIncoming,
  type Answer,
  type AnswerFor,
  type HistoryErrorCode,
  type Notice,
  type Version,
} from './protocol.ts'

/** The part of the Hocuspocus provider this needs. A test can stand in for it with a few lines. */
export interface HistoryTransport {
  sendStateless(payload: string): void
  on(event: 'stateless', listener: (data: { payload: string }) => void): unknown
  off(event: 'stateless', listener: (data: { payload: string }) => void): unknown
}

const CLIENT_MESSAGES: Partial<Record<HistoryErrorCode, string>> = {
  offline: 'History needs a connection to the server.',
  timeout: 'The server did not answer in time. Try again.',
}

export class HistoryError extends Error {
  readonly code: HistoryErrorCode

  constructor(code: HistoryErrorCode, message?: string) {
    super(message ?? CLIENT_MESSAGES[code] ?? 'Something went wrong with version history. Try again.')
    this.name = 'HistoryError'
    this.code = code
  }
}

interface Pending {
  op: Answer['op']
  resolve: (answer: Answer) => void
  reject: (error: HistoryError) => void
  timer: ReturnType<typeof setTimeout>
}

export interface HistoryClientOptions {
  /** How long to wait for an answer. */
  timeoutMs?: number
}

/**
 * Asks the server about the document's version history, over the connection the editor already has.
 *
 * Each request carries an id and the server's answer carries it back, so many requests can be in flight
 * and each gets exactly its own answer. A request ends in one of three ways, and never hangs: the
 * answer, an error (the server's, or `offline` / `timeout` / `invalid-response` decided here), or
 * `cancelAll` / `detach` when the connection goes away.
 *
 * It listens to the connection only while something is using it: the first request or notice
 * subscription starts listening, and `detach` stops. That makes it safe to create during rendering
 * (React may render twice and throw the first copy away) and to tear down and reuse.
 */
export class HistoryClient {
  private readonly transport: HistoryTransport
  private readonly timeoutMs: number
  private readonly pending = new Map<string, Pending>()
  private readonly noticeListeners = new Set<(notice: Notice) => void>()
  private readonly prefix = Math.random().toString(36).slice(2, 8)
  private counter = 0
  private attached = false

  constructor(transport: HistoryTransport, { timeoutMs = 15_000 }: HistoryClientOptions = {}) {
    this.transport = transport
    this.timeoutMs = timeoutMs
  }

  private readonly onStateless = ({ payload }: { payload: string }): void => {
    const incoming = parseIncoming(payload)
    if (incoming === null) return

    if (incoming.kind === 'notice') {
      for (const listener of this.noticeListeners) listener(incoming.notice)
      return
    }
    if (incoming.id === null) return // an error about nothing we can name: the request it belongs to times out
    const waiting = this.pending.get(incoming.id)
    if (!waiting) return // late, or not ours
    this.settle(incoming.id)

    if (incoming.kind === 'error') {
      waiting.reject(new HistoryError(incoming.code, incoming.message))
    } else if (incoming.answer.op !== waiting.op) {
      waiting.reject(new HistoryError('invalid-response'))
    } else {
      waiting.resolve(incoming.answer)
    }
  }

  private attach(): void {
    if (this.attached) return
    this.attached = true
    this.transport.on('stateless', this.onStateless)
  }

  private settle(id: string): void {
    const entry = this.pending.get(id)
    if (entry) clearTimeout(entry.timer)
    this.pending.delete(id)
  }

  private send(op: Answer['op'], params: Record<string, unknown>): Promise<Answer> {
    this.attach()
    this.counter += 1
    const id = `${this.prefix}-${this.counter}`

    return new Promise<Answer>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new HistoryError('timeout'))
      }, this.timeoutMs)
      this.pending.set(id, { op, timer, resolve, reject })
      try {
        this.transport.sendStateless(JSON.stringify({ type: `versions.${op}`, id, ...params }))
      } catch {
        this.settle(id)
        reject(new HistoryError('offline'))
      }
    })
  }

  private async ask<Op extends Answer['op']>(op: Op, params: Record<string, unknown> = {}): Promise<AnswerFor<Op>> {
    return (await this.send(op, params)).data as AnswerFor<Op>
  }

  async list(): Promise<Version[]> {
    return (await this.ask('list')).versions
  }

  async get(versionId: string): Promise<{ version: Version; content: JSONContent }> {
    const data = await this.ask('get', { versionId })
    return { version: data.version, content: asContent(data.content) }
  }

  async create(label: string): Promise<Version> {
    return (await this.ask('create', { label })).version
  }

  restore(versionId: string): Promise<{ restored: Version; safety: Version | null }> {
    return this.ask('restore', { versionId })
  }

  async remove(versionId: string): Promise<void> {
    await this.ask('delete', { versionId })
  }

  /** Be told when the history changed, or the document was restored, by anyone. Returns how to stop. */
  onNotice(listener: (notice: Notice) => void): () => void {
    this.attach()
    this.noticeListeners.add(listener)
    return () => this.noticeListeners.delete(listener)
  }

  /** End every request still waiting. Used when the connection drops: their answers will never come. */
  cancelAll(code: HistoryErrorCode = 'offline'): void {
    for (const [id, entry] of [...this.pending]) {
      this.settle(id)
      entry.reject(new HistoryError(code))
    }
  }

  /** Stop listening and end everything waiting. The client can be used again: it listens again when needed. */
  detach(): void {
    if (this.attached) this.transport.off('stateless', this.onStateless)
    this.attached = false
    this.cancelAll('offline')
    this.noticeListeners.clear()
  }
}
