import { describe, expect, it } from 'vitest'

import { parseIncoming } from './protocol.ts'

const ID = '2f6c1d1e-9d7b-4c0e-8f3a-1b2c3d4e5f60'
const version = { id: ID, kind: 'named', label: 'First', capturedAt: '2026-12-03T10:20:30.000Z', author: 'Alice', bytes: 120 }
const wire = (message: unknown): string => JSON.stringify(message)

describe('parseIncoming', () => {
  it('reads each kind of answer', () => {
    const answers = [
      { op: 'list', data: { versions: [version] } },
      { op: 'get', data: { version, content: { type: 'doc', content: [] } } },
      { op: 'create', data: { version } },
      { op: 'restore', data: { restored: version, safety: null } },
      { op: 'restore', data: { restored: version, safety: { ...version, kind: 'before-restore', label: null, author: 'Bob' } } },
      { op: 'delete', data: { id: ID } },
    ]
    for (const { op, data } of answers) {
      expect(parseIncoming(wire({ type: 'versions.ok', id: 'r1', op, data }))).toMatchObject({ kind: 'answer', id: 'r1' })
    }
  })

  it('reads an error, with or without a request id', () => {
    expect(parseIncoming(wire({ type: 'versions.error', id: 'r1', code: 'forbidden', message: 'No.' }))).toEqual({
      kind: 'error',
      id: 'r1',
      code: 'forbidden',
      message: 'No.',
    })
    expect(parseIncoming(wire({ type: 'versions.error', id: null, code: 'bad-request', message: 'x' }))).toMatchObject({ kind: 'error', id: null })
  })

  it('reads the two announcements', () => {
    expect(parseIncoming(wire({ type: 'versions.changed' }))).toEqual({ kind: 'notice', notice: { type: 'versions.changed' } })
    expect(parseIncoming(wire({ type: 'document.restored', by: 'Alice', capturedAt: '2026-12-03T10:20:30.000Z' }))).toEqual({
      kind: 'notice',
      notice: { type: 'document.restored', by: 'Alice', capturedAt: '2026-12-03T10:20:30.000Z' },
    })
  })

  it('ignores messages that are not about history (presence shares the channel), and anything that is not JSON', () => {
    for (const payload of [
      wire({ type: 'presence.self', id: 'p', name: 'A', color: '#000000' }),
      wire({ type: 'something.else' }),
      wire({ nothing: 'typed' }),
      wire([1, 2]),
      wire(null),
      wire('versions.ok'),
      'not json',
      '',
    ]) {
      expect(parseIncoming(payload)).toBeNull()
    }
  })

  it('turns an answer it cannot read into a failure for the request waiting on it, never into silence or a crash', () => {
    const broken = [
      { type: 'versions.ok', id: 'r1', op: 'list', data: { versions: [{ id: 'not-a-uuid' }] } },
      { type: 'versions.ok', id: 'r1', op: 'list', data: {} },
      { type: 'versions.ok', id: 'r1', op: 'explode', data: {} },
      { type: 'versions.ok', id: 'r1', op: 'get', data: { version, content: { type: 'paragraph' } } },
      { type: 'versions.ok', id: 'r1', op: 'create', data: { version: { ...version, capturedAt: 'yesterday' } } },
      { type: 'versions.ok', id: 'r1', op: 'create', data: { version: { ...version, label: 'x'.repeat(201) } } },
      { type: 'versions.ok', id: 'r1', op: 'create', data: { version: { ...version, kind: 'secret' } } },
    ]
    for (const message of broken) {
      expect(parseIncoming(wire(message))).toMatchObject({ kind: 'error', id: 'r1', code: 'invalid-response' })
    }
    expect(parseIncoming(wire({ type: 'versions.ok', op: 'list', data: {} }))).toBeNull() // no id to answer
  })

  it('ignores an error or announcement that is malformed', () => {
    expect(parseIncoming(wire({ type: 'versions.error', id: 'r1', code: 'made-up', message: 'x' }))).toBeNull()
    expect(parseIncoming(wire({ type: 'versions.error', id: 'r1', code: 'busy' }))).toBeNull()
    expect(parseIncoming(wire({ type: 'document.restored', by: 'Alice', capturedAt: 'later' }))).toBeNull()
    expect(parseIncoming(wire({ type: 'document.restored', capturedAt: '2026-12-03T10:20:30.000Z' }))).toBeNull()
  })
})
