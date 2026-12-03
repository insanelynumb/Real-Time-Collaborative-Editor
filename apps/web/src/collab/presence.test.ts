import { describe, expect, it } from 'vitest'

import { initials, otherPeople, parseSelfMessage } from './presence.ts'

const person = (id: string, name: string, color = '#1d4ed8') => ({ user: { id, name, color } })

describe('parseSelfMessage', () => {
  it('reads what the server says about this connection', () => {
    const payload = JSON.stringify({ type: 'presence.self', id: 'abc123abc123', name: 'Ada', color: '#b91c1c' })
    expect(parseSelfMessage(payload)).toEqual({ id: 'abc123abc123', name: 'Ada', color: '#b91c1c' })
  })

  it.each([
    ['not JSON', 'nope'],
    ['another message type', JSON.stringify({ type: 'something.else', id: 'a', name: 'Ada', color: '#b91c1c' })],
    ['a colour that is not #rrggbb', JSON.stringify({ type: 'presence.self', id: 'a', name: 'Ada', color: 'red' })],
    ['a colour that smuggles CSS', JSON.stringify({ type: 'presence.self', id: 'a', name: 'Ada', color: '#b91c1c; background: url(x)' })],
    ['a missing name', JSON.stringify({ type: 'presence.self', id: 'a', color: '#b91c1c' })],
    ['an absurdly long name', JSON.stringify({ type: 'presence.self', id: 'a', name: 'x'.repeat(500), color: '#b91c1c' })],
  ])('ignores %s', (_label, payload) => {
    expect(parseSelfMessage(payload)).toBeNull()
  })
})

describe('otherPeople', () => {
  it('lists each person once, however many tabs they have open', () => {
    const states = new Map<number, unknown>([
      [1, person('p-ada', 'Ada')],
      [2, person('p-ada', 'Ada')],
      [3, person('p-bob', 'Bob')],
    ])
    expect(otherPeople(states, 99, undefined).map((p) => p.name)).toEqual(['Ada', 'Bob'])
  })

  it('leaves out this very tab, and this person’s other tabs (they are shown as "You")', () => {
    const states = new Map<number, unknown>([
      [10, person('p-me', 'Me')],
      [11, person('p-me', 'Me')],
      [12, person('p-bob', 'Bob')],
    ])
    expect(otherPeople(states, 10, 'p-me').map((p) => p.name)).toEqual(['Bob'])
  })

  it('sorts by name so the list does not jump around as people type', () => {
    const states = new Map<number, unknown>([
      [1, person('p-3', 'Cleo')],
      [2, person('p-1', 'Ada')],
      [3, person('p-2', 'Bob')],
    ])
    expect(otherPeople(states, 99, undefined).map((p) => p.name)).toEqual(['Ada', 'Bob', 'Cleo'])
  })

  it('ignores a state that has no valid user, instead of showing a blank or hostile entry', () => {
    const states = new Map<number, unknown>([
      [1, { cursor: null }],
      [2, null],
      [3, 'text'],
      [4, person('p-evil', 'Eve', 'red; position: fixed')],
      [5, person('p-evil2', '<img src=x onerror=alert(1)>', '#00ff00')],
      [6, person('p-ok', 'Ok')],
    ])
    // A script-looking NAME is still just text (React escapes it); an invalid COLOUR is rejected.
    expect(otherPeople(states, 99, undefined).map((p) => p.id)).toEqual(['p-evil2', 'p-ok'])
  })
})

describe('initials', () => {
  it.each([
    ['Ada Lovelace', 'AL'],
    ['ada', 'A'],
    ['  grace   brewster   hopper ', 'GB'],
    ['李 雷', '李雷'],
    ['😀 Smile', '😀S'],
    ['', '?'],
    ['   ', '?'],
  ])('%j -> %s', (name, expected) => {
    expect(initials(name)).toBe(expected)
  })
})
