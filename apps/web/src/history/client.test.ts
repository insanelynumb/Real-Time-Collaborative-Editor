import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { HistoryClient, HistoryError, type HistoryTransport } from './client.ts'

const ID = '2f6c1d1e-9d7b-4c0e-8f3a-1b2c3d4e5f60'
const version = { id: ID, kind: 'named', label: 'First', capturedAt: '2026-12-03T10:20:30.000Z', author: 'Alice', bytes: 120 }

/** A connection that records what is sent and lets a test play the server. */
class FakeTransport implements HistoryTransport {
  sent: Array<Record<string, unknown>> = []
  listeners = new Set<(data: { payload: string }) => void>()
  failSending = false

  sendStateless(payload: string): void {
    if (this.failSending) throw new Error('socket is closed')
    this.sent.push(JSON.parse(payload) as Record<string, unknown>)
  }
  on(_event: 'stateless', listener: (data: { payload: string }) => void): void {
    this.listeners.add(listener)
  }
  off(_event: 'stateless', listener: (data: { payload: string }) => void): void {
    this.listeners.delete(listener)
  }

  /** The server says something. */
  receive(message: unknown): void {
    const payload = typeof message === 'string' ? message : JSON.stringify(message)
    for (const listener of [...this.listeners]) listener({ payload })
  }
  /** The server answers the request sent at `index`, echoing its id. */
  answer(index: number, op: string, data: unknown): void {
    this.receive({ type: 'versions.ok', id: this.sent[index]?.id, op, data })
  }
  fail(index: number, code: string, message = 'Nope.'): void {
    this.receive({ type: 'versions.error', id: this.sent[index]?.id, code, message })
  }
}

let transport: FakeTransport
let client: HistoryClient

beforeEach(() => {
  vi.useFakeTimers()
  transport = new FakeTransport()
  client = new HistoryClient(transport, { timeoutMs: 5_000 })
})
afterEach(() => {
  client.detach()
  vi.useRealTimers()
})

describe('HistoryClient requests', () => {
  it('sends a request with an id and resolves with the server’s answer to it', async () => {
    const pending = client.list()

    expect(transport.sent).toHaveLength(1)
    expect(transport.sent[0]).toMatchObject({ type: 'versions.list' })
    expect(typeof transport.sent[0]?.id).toBe('string')
    transport.answer(0, 'list', { versions: [version] })

    await expect(pending).resolves.toEqual([version])
  })

  it('sends each operation with the right type and parameters', () => {
    void client.get(ID).catch(() => undefined)
    void client.create('Sent to the client').catch(() => undefined)
    void client.restore(ID).catch(() => undefined)
    void client.remove(ID).catch(() => undefined)

    expect(transport.sent.map((message) => ({ ...message, id: undefined }))).toEqual([
      { type: 'versions.get', versionId: ID },
      { type: 'versions.create', label: 'Sent to the client' },
      { type: 'versions.restore', versionId: ID },
      { type: 'versions.delete', versionId: ID },
    ])
  })

  it('gives each of several requests in flight its own answer, whatever order they come back in', async () => {
    const first = client.list()
    const second = client.create('Two')
    const third = client.get(ID)

    transport.answer(2, 'get', { version, content: { type: 'doc' } })
    transport.answer(0, 'list', { versions: [] })
    transport.answer(1, 'create', { version })

    await expect(first).resolves.toEqual([])
    await expect(second).resolves.toEqual(version)
    await expect(third).resolves.toEqual({ version, content: { type: 'doc' } })
  })

  it('uses a different id for every request', () => {
    void client.list().catch(() => undefined)
    void client.list().catch(() => undefined)
    void client.list().catch(() => undefined)
    expect(new Set(transport.sent.map((m) => m.id)).size).toBe(3)
  })

  it('fails with the server’s error code and message', async () => {
    const pending = client.restore(ID)
    transport.fail(0, 'not-found', 'That version no longer exists.')

    await expect(pending).rejects.toMatchObject({ name: 'HistoryError', code: 'not-found', message: 'That version no longer exists.' })
  })

  it('fails with "timeout" when no answer comes, and does not leak the request', async () => {
    const pending = client.list()
    const settled = expect(pending).rejects.toMatchObject({ code: 'timeout' })

    await vi.advanceTimersByTimeAsync(5_000)
    await settled

    // A very late answer is ignored rather than resolving something that already failed.
    expect(() => transport.answer(0, 'list', { versions: [] })).not.toThrow()
  })

  it('does not time out a request that was answered in time', async () => {
    const pending = client.list()
    transport.answer(0, 'list', { versions: [] })
    await pending
    await vi.advanceTimersByTimeAsync(60_000) // nothing fires later
  })

  it('fails with "invalid-response" when the answer is for a different operation', async () => {
    const pending = client.list()
    transport.answer(0, 'delete', { id: ID })
    await expect(pending).rejects.toMatchObject({ code: 'invalid-response' })
  })

  it('fails with "invalid-response" when the answer is not shaped as promised', async () => {
    const pending = client.list()
    transport.answer(0, 'list', { versions: 'many' })
    await expect(pending).rejects.toMatchObject({ code: 'invalid-response' })
  })

  it('fails with "offline" if the connection cannot take the message', async () => {
    transport.failSending = true
    await expect(client.list()).rejects.toMatchObject({ code: 'offline', message: 'History needs a connection to the server.' })
  })

  it('ignores answers to requests it never made, announcements for others, and presence', async () => {
    const pending = client.list()
    transport.receive({ type: 'versions.ok', id: 'someone-elses', op: 'list', data: { versions: [] } })
    transport.receive({ type: 'versions.error', id: null, code: 'bad-request', message: 'x' })
    transport.receive({ type: 'presence.self', id: 'p', name: 'A', color: '#000000' })
    transport.receive('garbage')

    transport.answer(0, 'list', { versions: [version] })
    await expect(pending).resolves.toEqual([version])
  })
})

describe('HistoryClient when the connection goes away', () => {
  it('cancelAll fails every waiting request at once, with the code given', async () => {
    const a = client.list()
    const b = client.create('x')
    const settled = Promise.all([expect(a).rejects.toMatchObject({ code: 'offline' }), expect(b).rejects.toMatchObject({ code: 'offline' })])

    client.cancelAll()

    await settled
  })

  it('detach fails what is waiting and stops listening; using it again listens again', async () => {
    const waiting = client.list()
    const settled = expect(waiting).rejects.toMatchObject({ code: 'offline' })

    client.detach()
    await settled
    expect(transport.listeners.size).toBe(0)

    const again = client.list()
    expect(transport.listeners.size).toBe(1)
    transport.answer(1, 'list', { versions: [] })
    await expect(again).resolves.toEqual([])
  })

  it('never listens twice, however many times it is used', () => {
    void client.list().catch(() => undefined)
    void client.list().catch(() => undefined)
    client.onNotice(() => undefined)
    expect(transport.listeners.size).toBe(1)
  })

  it('does not listen at all until it is used (so creating one while rendering leaks nothing)', () => {
    expect(transport.listeners.size).toBe(0)
  })
})

describe('HistoryClient announcements', () => {
  it('passes the two announcements to whoever asked, and stops when told to', () => {
    const heard: unknown[] = []
    const stop = client.onNotice((notice) => heard.push(notice))

    transport.receive({ type: 'versions.changed' })
    transport.receive({ type: 'document.restored', by: 'Alice', capturedAt: '2026-12-03T10:20:30.000Z' })
    stop()
    transport.receive({ type: 'versions.changed' })

    expect(heard).toEqual([
      { type: 'versions.changed' },
      { type: 'document.restored', by: 'Alice', capturedAt: '2026-12-03T10:20:30.000Z' },
    ])
  })

  it('does not mistake an announcement for an answer', async () => {
    const pending = client.list()
    transport.receive({ type: 'versions.changed' })
    transport.answer(0, 'list', { versions: [] })
    await expect(pending).resolves.toEqual([])
  })

  it('HistoryError carries a readable message for every code it decides itself', () => {
    expect(new HistoryError('timeout').message).toMatch(/did not answer/)
    expect(new HistoryError('offline').message).toMatch(/connection/)
    expect(new HistoryError('invalid-response').message).toMatch(/Try again/)
  })
})
