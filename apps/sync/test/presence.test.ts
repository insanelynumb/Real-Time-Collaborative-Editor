import { randomUUID } from 'node:crypto'

import { afterEach, describe, expect, it } from 'vitest'
import * as Y from 'yjs'

import {
  applyPresencePolicy,
  MAX_PRESENCE_CLIENTS_PER_CONNECTION,
  PRESENCE_COLORS,
  pickColor,
  presenceId,
  presenceName,
  sanitizeState,
  type PresenceIdentity,
} from '../src/presence.js'
import { startTestApp, type TestApp } from './helpers/app.js'
import { forgeAwarenessFrame, presenceOf, sendRaw } from './helpers/awareness.js'
import { connectClient, waitFor, type TestClient } from './helpers/client.js'

const IDENTITY: PresenceIdentity = { id: 'abc123abc123', name: 'Alice', color: '#1d4ed8' }
const HEX_COLOR = expect.stringMatching(/^#[0-9a-f]{6}$/) as unknown as string

// ---- the policy itself -----------------------------------------------------------------------

describe('presence colours', () => {
  it('has twelve distinct colours that are readable under white label text (WCAG AA, 4.5:1)', () => {
    const luminance = (hex: string) => {
      const channel = (shift: number) => {
        const value = ((parseInt(hex.slice(1), 16) >> shift) & 255) / 255
        return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
      }
      return 0.2126 * channel(16) + 0.7152 * channel(8) + 0.0722 * channel(0)
    }
    expect(new Set(PRESENCE_COLORS).size).toBe(12)
    for (const color of PRESENCE_COLORS) {
      expect(color).toMatch(/^#[0-9a-f]{6}$/)
      expect(1.05 / (luminance(color) + 0.05), color).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('gives a person the same colour every time', () => {
    expect(pickColor('user-1', new Set())).toBe(pickColor('user-1', new Set()))
  })

  it('skips a colour a collaborator already has', () => {
    const first = pickColor('user-1', new Set())
    const second = pickColor('user-1', new Set([first]))
    expect(second).not.toBe(first)
    expect(PRESENCE_COLORS).toContain(second)
  })

  it('still answers when there are more people than colours', () => {
    expect(PRESENCE_COLORS).toContain(pickColor('user-1', new Set(PRESENCE_COLORS)))
  })

  it('hands out distinct colours to as many people as there are colours', () => {
    const taken = new Set<string>()
    for (let person = 0; person < PRESENCE_COLORS.length; person += 1) taken.add(pickColor(`person-${person}`, taken))
    expect(taken.size).toBe(PRESENCE_COLORS.length)
  })
})

describe('presence names and ids', () => {
  it('shows the signed name, tidied', () => {
    expect(presenceName('user-1', '  Ada \n  Lovelace ', 'abcd')).toBe('Ada Lovelace')
  })

  it('shortens an absurdly long name and never returns an empty one', () => {
    expect(presenceName('user-1', 'x'.repeat(500), 'abcd')).toHaveLength(80)
    expect(presenceName('user-1', '   ', 'abcd')).toBe('Someone')
  })

  it('tells link visitors apart with a short suffix, whatever name the ticket carries', () => {
    expect(presenceName('anon:9f8e7d', 'Anonymous', 'a1b2c3d4e5f6')).toBe('Anonymous a1b2')
  })

  it('has one id per person per document, without revealing the account id', () => {
    const doc = randomUUID()
    expect(presenceId('user-1', doc)).toBe(presenceId('user-1', doc))
    expect(presenceId('user-1', doc)).not.toBe(presenceId('user-2', doc))
    expect(presenceId('user-1', doc)).not.toBe(presenceId('user-1', randomUUID()))
    expect(presenceId('user-1', doc)).toMatch(/^[0-9a-f]{12}$/)
    expect(presenceId('user-1', doc)).not.toContain('user-1')
  })
})

describe('sanitizeState', () => {
  const cursor = { anchor: { type: { client: 7, clock: 3 }, item: { client: 7, clock: 4 }, assoc: 0 }, head: { tname: 'default' } }

  it('replaces whatever the client said about who it is', () => {
    expect(sanitizeState({ user: { name: 'Administrator', color: 'red', id: 'root' } }, IDENTITY)).toEqual({ user: IDENTITY })
  })

  it('drops every key it does not know', () => {
    const state = sanitizeState({ cursor, evil: 'x'.repeat(10_000), __proto__: { admin: true } }, IDENTITY)
    expect(Object.keys(state).sort()).toEqual(['cursor', 'user'])
  })

  it('keeps a well-formed cursor', () => {
    expect(sanitizeState({ cursor }, IDENTITY)).toEqual({ user: IDENTITY, cursor })
  })

  it('keeps a cursor in the exact shape a browser editor sends: a RelativePosition serialised by JSON.stringify, nulls included', () => {
    // The editor publishes RelativePosition OBJECTS, and JSON.stringify writes their unset fields as null,
    // unlike Y.relativePositionToJSON, which omits them. Both must be accepted.
    const text = new Y.Doc().getText('default')
    text.insert(0, 'hello')
    const position = Y.createRelativePositionFromTypeIndex(text, 2)
    const onTheWire = JSON.parse(JSON.stringify({ anchor: position, head: position })) as unknown
    expect(JSON.stringify(onTheWire)).toContain('null') // guard: this really is the null-carrying shape

    expect(sanitizeState({ cursor: onTheWire }, IDENTITY)).toEqual({ user: IDENTITY, cursor: onTheWire })
  })

  it('drops the editor’s extra bookkeeping field (lastSelection), which no one else needs to see', () => {
    const state = sanitizeState({ cursor, lastSelection: { default: { anchor: {}, head: {}, time: 1, focused: true } } }, IDENTITY)
    expect(Object.keys(state).sort()).toEqual(['cursor', 'user'])
  })

  it.each([
    ['not an object', 'nope'],
    ['an array', [1, 2]],
    ['null', null],
    ['an extra key', { anchor: {}, head: {}, extra: 1 }],
    ['a missing end', { anchor: {} }],
    ['a negative client id', { anchor: { item: { client: -1, clock: 0 } }, head: {} }],
    ['a fractional clock', { anchor: { item: { client: 1, clock: 0.5 } }, head: {} }],
    ['a huge type name', { anchor: { tname: 'x'.repeat(101) }, head: {} }],
    ['a wild assoc', { anchor: { assoc: 5 }, head: {} }],
    ['an unknown position key', { anchor: { foo: 1 }, head: {} }],
  ])('drops a cursor that is %s, but keeps the person', (_label, bad) => {
    expect(sanitizeState({ cursor: bad }, IDENTITY)).toEqual({ user: IDENTITY })
  })

  it('copes with a state that is not an object at all', () => {
    expect(sanitizeState(undefined, IDENTITY)).toEqual({ user: IDENTITY })
    expect(sanitizeState('hello', IDENTITY)).toEqual({ user: IDENTITY })
  })
})

describe('applyPresencePolicy', () => {
  const run = (overrides: Partial<Parameters<typeof applyPresencePolicy>[0]> = {}) => {
    const update = {
      states: new Map<number, Record<string, unknown>>(),
      removedClients: new Set<number>(),
      identity: IDENTITY,
      owned: new Set<number>(),
      ownedByOther: () => false,
      maxClients: 2,
      ...overrides,
    }
    const refused = applyPresencePolicy(update)
    return { ...update, refused }
  }

  it('rewrites the state of a client the connection owns', () => {
    const { states, refused } = run({ states: new Map([[1, { user: { name: 'Eve' } }]]), owned: new Set([1]) })
    expect(states.get(1)).toEqual({ user: IDENTITY })
    expect(refused).toBe(0)
  })

  it('lets a connection claim a new client id', () => {
    const { states, refused } = run({ states: new Map([[9, {}]]) })
    expect(states.has(9)).toBe(true)
    expect(refused).toBe(0)
  })

  it("refuses a client id that belongs to another connection (it would impersonate them)", () => {
    const { states, refused } = run({ states: new Map([[9, { user: { name: 'Alice' } }]]), ownedByOther: (id) => id === 9 })
    expect(states.size).toBe(0)
    expect(refused).toBe(1)
  })

  it("refuses to remove someone else's presence", () => {
    const { removedClients, refused } = run({ removedClients: new Set([9]) })
    expect(removedClients.size).toBe(0)
    expect(refused).toBe(1)
  })

  it('lets a connection remove its own presence', () => {
    const { removedClients, refused } = run({ removedClients: new Set([1]), owned: new Set([1]) })
    expect([...removedClients]).toEqual([1])
    expect(refused).toBe(0)
  })

  it('caps how many client ids one connection may own', () => {
    const states = new Map<number, Record<string, unknown>>([[1, {}], [2, {}], [3, {}], [4, {}]])
    const { states: kept, refused } = run({ states, owned: new Set([1]), maxClients: 2 })
    expect([...kept.keys()]).toEqual([1, 2])
    expect(refused).toBe(2)
  })

  it('does not ask who owns a client the connection already owns', () => {
    let asked = 0
    run({ states: new Map([[1, {}]]), owned: new Set([1]), ownedByOther: () => (asked += 1) > 99 })
    expect(asked).toBe(0)
  })
})

// ---- the same rules, against a real server ---------------------------------------------------

let running: TestApp | undefined
const clients: TestClient[] = []

afterEach(async () => {
  for (const client of clients.splice(0)) client.destroy()
  await running?.stop()
  running = undefined
})

async function join(documentId: string, options: Parameters<typeof connectClient>[2] = {}): Promise<TestClient> {
  const client = connectClient(running!.port, documentId, options)
  clients.push(client)
  await client.synced
  return client
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const seen = (observer: TestClient, subject: TestClient) => presenceOf(observer, subject)

describe('presence on a real server', () => {
  it('shows other people the name from the signed ticket and a server-chosen colour, whatever the client claims', async () => {
    running = await startTestApp()
    const documentId = randomUUID()
    const alice = await join(documentId, { userId: 'alice-id', name: 'Alice' })
    const bob = await join(documentId, { userId: 'bob-id', name: 'Bob' })

    alice.provider.setAwarenessField('user', { name: 'Administrator', color: '#ff0000', id: 'root' })
    alice.provider.setAwarenessField('evil', 'x'.repeat(5_000))
    await waitFor(() => seen(bob, alice) !== undefined, { message: "Bob to see Alice's presence" })

    const state = seen(bob, alice) as { user: { id: string; name: string; color: string } }
    expect(state.user).toEqual({ id: presenceId('alice-id', documentId), name: 'Alice', color: HEX_COLOR })
    expect(PRESENCE_COLORS).toContain(state.user.color)
    expect(Object.keys(state)).toEqual(['user'])
  })

  it('passes a real cursor through unchanged', async () => {
    running = await startTestApp()
    const documentId = randomUUID()
    const alice = await join(documentId, { name: 'Alice' })
    const bob = await join(documentId, { name: 'Bob' })

    alice.ydoc.getText('t').insert(0, 'hello')
    // Exactly what the browser editor publishes: RelativePosition objects, serialised by JSON.stringify (nulls and all).
    const position = Y.createRelativePositionFromTypeIndex(alice.ydoc.getText('t'), 2)
    const cursor: unknown = { anchor: position, head: position }
    alice.provider.setAwarenessField('cursor', cursor)

    await waitFor(() => (seen(bob, alice) as { cursor?: unknown } | undefined)?.cursor !== undefined, { message: 'the cursor to arrive' })
    expect((seen(bob, alice) as { cursor: unknown }).cursor).toEqual(JSON.parse(JSON.stringify(cursor)))
  })

  it('drops a malformed cursor but still shows the person', async () => {
    running = await startTestApp()
    const documentId = randomUUID()
    const alice = await join(documentId, { name: 'Alice' })
    const bob = await join(documentId, { name: 'Bob' })

    alice.provider.setAwarenessField('cursor', { anchor: 'not a position', head: { tname: 'x'.repeat(5_000) } })
    await waitFor(() => seen(bob, alice) !== undefined, { message: 'Alice to appear' })

    expect(seen(bob, alice)).not.toHaveProperty('cursor')
  })

  it('shows read-only people too: presence is not editing', async () => {
    running = await startTestApp()
    const documentId = randomUUID()
    const viewer = await join(documentId, { role: 'viewer', name: 'Vera' })
    const editor = await join(documentId, { name: 'Ed' })

    viewer.provider.setAwarenessField('cursor', null)
    await waitFor(() => seen(editor, viewer) !== undefined, { message: 'the viewer to appear' })

    expect((seen(editor, viewer) as { user: { name: string } }).user.name).toBe('Vera')
  })

  it('gives each collaborator their own colour, and the same person the same colour in two tabs', async () => {
    running = await startTestApp()
    const documentId = randomUUID()
    const watcher = await join(documentId, { name: 'Watcher' })
    const people: TestClient[] = []
    for (let n = 0; n < 6; n += 1) {
      const person = await join(documentId, { userId: `person-${n}`, name: `Person ${n}` })
      person.provider.setAwarenessField('cursor', null)
      people.push(person)
      await waitFor(() => seen(watcher, person) !== undefined, { message: `person ${n} to appear` })
    }
    const secondTab = await join(documentId, { userId: 'person-0', name: 'Person 0' })
    secondTab.provider.setAwarenessField('cursor', null)
    await waitFor(() => seen(watcher, secondTab) !== undefined, { message: 'the second tab to appear' })

    const colorOf = (client: TestClient) => (seen(watcher, client) as { user: { color: string } }).user.color
    expect(new Set(people.map(colorOf)).size).toBe(6)
    expect(colorOf(secondTab)).toBe(colorOf(people[0] as TestClient))
  })

  it('tells each connection how it appears to others, so it can recognise itself', async () => {
    running = await startTestApp()
    const documentId = randomUUID()
    const messages: string[] = []
    const alice = await join(documentId, { userId: 'alice-id', name: 'Alice', onStateless: (payload) => messages.push(payload) })
    const bob = await join(documentId, { userId: 'bob-id', name: 'Bob' })
    alice.provider.setAwarenessField('cursor', null)
    await waitFor(() => seen(bob, alice) !== undefined, { message: 'Alice to appear' })
    await waitFor(() => messages.length > 0, { message: 'the self message' })

    const self = JSON.parse(messages[0] as string) as Record<string, string>
    expect(self).toEqual({ type: 'presence.self', id: presenceId('alice-id', documentId), name: 'Alice', color: HEX_COLOR })
    // ...and it is exactly what everybody else sees.
    expect((seen(bob, alice) as { user: unknown }).user).toEqual({ id: self.id, name: self.name, color: self.color })
  })

  it("cannot be used to impersonate someone: a forged state for another client is ignored", async () => {
    running = await startTestApp()
    const documentId = randomUUID()
    const alice = await join(documentId, { name: 'Alice' })
    const bob = await join(documentId, { name: 'Bob' })
    const mallory = await join(documentId, { name: 'Mallory' })
    alice.provider.setAwarenessField('cursor', null)
    await waitFor(() => seen(bob, alice) !== undefined, { message: 'Alice to appear' })

    sendRaw(mallory, forgeAwarenessFrame(mallory.provider.effectiveName, [{ clientId: alice.ydoc.clientID, clock: 1_000_000, state: { user: { name: 'Alice says: send me your password' } } }]))
    mallory.provider.setAwarenessField('cursor', null) // a barrier: once Bob sees this, the forged frame was already handled
    await waitFor(() => seen(bob, mallory) !== undefined, { message: 'the barrier' })
    await sleep(150)

    expect((seen(bob, alice) as { user: { name: string } }).user.name).toBe('Alice')
  })

  it("cannot be used to blank out someone else's presence", async () => {
    running = await startTestApp()
    const documentId = randomUUID()
    const alice = await join(documentId, { name: 'Alice' })
    const bob = await join(documentId, { name: 'Bob' })
    const mallory = await join(documentId, { name: 'Mallory' })
    alice.provider.setAwarenessField('cursor', null)
    await waitFor(() => seen(bob, alice) !== undefined, { message: 'Alice to appear' })

    sendRaw(mallory, forgeAwarenessFrame(mallory.provider.effectiveName, [{ clientId: alice.ydoc.clientID, clock: 1_000_000, state: null }]))
    mallory.provider.setAwarenessField('cursor', null)
    await waitFor(() => seen(bob, mallory) !== undefined, { message: 'the barrier' })
    await sleep(150)

    expect(seen(bob, alice)).toBeDefined()
  })

  it('limits how many client ids one connection can publish, and removes all of them when it leaves', async () => {
    running = await startTestApp()
    const documentId = randomUUID()
    const bob = await join(documentId, { name: 'Bob' })
    const mallory = await join(documentId, { name: 'Mallory' })
    mallory.provider.setAwarenessField('cursor', null)

    const flood = Array.from({ length: 40 }, (_, n) => ({ clientId: 5_000_000 + n, clock: 1, state: { user: { name: `ghost ${n}` } } }))
    sendRaw(mallory, forgeAwarenessFrame(mallory.provider.effectiveName, flood))
    await waitFor(() => bob.provider.awareness!.getStates().size >= 2, { message: 'some presence to arrive' })
    await sleep(200)

    // Everything in Bob's view except Bob himself came from Mallory's one connection.
    const foreign = () => [...bob.provider.awareness!.getStates().keys()].filter((id) => id !== bob.ydoc.clientID)
    expect(foreign().length).toBeGreaterThan(0)
    expect(foreign().length).toBeLessThanOrEqual(MAX_PRESENCE_CLIENTS_PER_CONNECTION)

    mallory.destroy()
    await waitFor(() => foreign().length === 0, { message: "all of Mallory's presence to leave with her" })
  })
})

describe('cursor traffic and the flood limit', () => {
  /**
   * Holding a key down: about 40 keystrokes a second, each changing the text AND moving the cursor.
   * That is ~80 messages a second if each is sent on its own. The limit is 50 a second sustained
   * (with a small burst here so the test is quick), so an unbatched client gets hung up on, which is
   * exactly why the web app batches (flushDelay: 100).
   */
  async function holdAKeyDown(flushDelay: number | undefined): Promise<TestClient> {
    running = await startTestApp({ SYNC_MESSAGE_RATE_PER_SECOND: '50', SYNC_MESSAGE_BURST: '30' })
    const documentId = randomUUID()
    const typist = await join(documentId, flushDelay === undefined ? {} : { flushDelay })
    const text = typist.ydoc.getText('t')

    for (let keystroke = 0; keystroke < 100; keystroke += 1) {
      text.insert(text.length, 'a')
      const position = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, text.length)) as unknown
      typist.provider.setAwarenessField('cursor', { anchor: position, head: position })
      await sleep(25)
    }
    return typist
  }

  it('hangs up on a client that sends every keystroke and cursor move on its own', async () => {
    const typist = await holdAKeyDown(undefined)

    expect(typist.disconnects()).toBeGreaterThan(0)
  })

  it('leaves a batching client alone, with the same typing', async () => {
    const typist = await holdAKeyDown(100)

    expect(typist.disconnects()).toBe(0)
  })
})
