/**
 * Simulated people, shared by the load test (scripts/load.ts) and the chaos test (scripts/chaos.ts).
 *
 * Each person is a real Hocuspocus provider (the library the web app uses) on its own WebSocket, going
 * through the router like a browser would. Some of them type: a keystroke is a character inserted at a
 * random place in a shared text (so edits interleave like real concurrent typing) plus a timestamp in a
 * small map, which whoever receives it reads against the clock again to learn how long it took to arrive.
 * Both ends are this one process, so there is one clock and no clock-skew to worry about.
 */
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'

import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider'
import { WebSocket as NodeWebSocket } from 'ws'
import * as Y from 'yjs'

import type { TicketMinter } from './tickets.js'

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz'

export interface ClientOptions {
  /** ws://host:port of the router (no trailing path). */
  sync: string
  /** The Origin a browser on the web app's page would send. */
  origin: string
  /** Client-side batching. 0 measures the servers alone; the web app uses 100. */
  flushDelayMs: number
}

interface Ping {
  seq: number
  t: number
}

export interface Member {
  index: number
  writer: boolean
  ydoc: Y.Doc
  provider: HocuspocusProvider
  socket: HocuspocusProviderWebsocket
  /** When this person first had the document (performance.now()). */
  syncedAt: number | undefined
  /** When they most recently finished (re)syncing. */
  lastSyncedAt: number | undefined
  /** Connected AND up to date with the server right now. */
  inSync: boolean
  /** Keystrokes typed so far. */
  sent: number
  timer: NodeJS.Timeout | undefined
}

export interface Room {
  id: string
  members: Member[]
}

export interface Metrics {
  connectMs: number[]
  latencyMs: number[]
  /** How the server (or network) ended connections: "code reason" -> count. */
  closes: Map<string, number>
  authFailures: Map<string, number>
  /** Deliveries are only recorded while this is true (so warm-up is left out). */
  measuring: boolean
  /** Set before the clients are taken down on purpose, so that is not counted as the server hanging up. */
  tearingDown: boolean
}

export function createMetrics(): Metrics {
  return { connectMs: [], latencyMs: [], closes: new Map(), authFailures: new Map(), measuring: false, tearingDown: false }
}

const bump = (counter: Map<string, number>, key: string): void => void counter.set(key, (counter.get(key) ?? 0) + 1)
export const total = (counter: Map<string, number>): number => [...counter.values()].reduce((a, b) => a + b, 0)

export function openMember(room: Room, index: number, writer: boolean, options: ClientOptions, minter: TicketMinter, metrics: Metrics): Member {
  const origin = options.origin
  // `ws`, not Node's built-in client, because only `ws` lets us send the Origin header a browser would.
  class OriginSocket extends NodeWebSocket {
    constructor(address: string | URL, protocols?: string | string[]) {
      super(address, protocols, { headers: { Origin: origin } })
      this.on('error', () => undefined) // closing a socket that is still connecting raises one; it is not news
    }
  }

  const ydoc = new Y.Doc()
  const socket = new HocuspocusProviderWebsocket({
    url: `${options.sync}/${room.id}`,
    WebSocketPolyfill: OriginSocket,
    maxAttempts: 0, // never give up, like the web app
    jitter: true,
  })
  const startedAt = performance.now()
  const member: Member = {
    index,
    writer,
    ydoc,
    provider: undefined as unknown as HocuspocusProvider,
    socket,
    syncedAt: undefined,
    lastSyncedAt: undefined,
    inSync: false,
    sent: 0,
    timer: undefined,
  }

  member.provider = new HocuspocusProvider({
    name: room.id,
    document: ydoc,
    websocketProvider: socket,
    flushDelay: options.flushDelayMs,
    token: () => minter.mint({ documentId: room.id, role: writer ? 'editor' : 'viewer', userId: `load-${room.id.slice(0, 8)}-${index}`, name: `Load ${index}` }),
    onSynced: () => {
      member.inSync = true
      member.lastSyncedAt = performance.now()
      if (member.syncedAt === undefined) {
        member.syncedAt = member.lastSyncedAt
        metrics.connectMs.push(member.syncedAt - startedAt)
      }
    },
    onAuthenticationFailed: ({ reason }: { reason: string }) => bump(metrics.authFailures, reason),
  })
  member.provider.attach()
  member.provider.awareness?.setLocalStateField('user', { name: `Load ${index}`, color: '#6366f1' })

  socket.on('close', ({ event }: { event?: { code?: number; reason?: string } }) => {
    member.inSync = false
    if (!metrics.tearingDown) bump(metrics.closes, `${event?.code ?? '?'} ${event?.reason ?? ''}`.trim())
  })

  const ping = ydoc.getMap<Ping>('ping')
  ping.observe((event) => {
    if (event.transaction.local || !metrics.measuring) return
    const now = performance.now()
    for (const key of event.keysChanged as Set<string>) {
      const value = ping.get(key)
      if (value !== undefined) metrics.latencyMs.push(now - value.t)
    }
  })
  return member
}

/**
 * Open `documents` rooms of `clientsPerDocument` people each, the first `writersPerDocument` of whom can
 * type, arriving at `connectsPerSecond` (people do not all arrive in the same millisecond).
 */
export async function openFleet(
  shape: { documents: number; clientsPerDocument: number; writersPerDocument: number; connectsPerSecond: number },
  options: ClientOptions,
  minter: TicketMinter,
  metrics: Metrics,
): Promise<Room[]> {
  const rooms: Room[] = Array.from({ length: shape.documents }, () => ({ id: randomUUID(), members: [] }))
  for (const room of rooms) {
    for (let index = 0; index < shape.clientsPerDocument; index += 1) {
      room.members.push(openMember(room, index, index < shape.writersPerDocument, options, minter, metrics))
      await sleep(1000 / shape.connectsPerSecond)
    }
  }
  return rooms
}

export const everyoneIn = (rooms: Room[]): Member[] => rooms.flatMap((room) => room.members)

/** Wait until `done()` or the timeout; returns whether it became true. */
export async function waitUntil(done: () => boolean, timeoutMs: number, pollMs = 50): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (done()) return true
    await sleep(pollMs)
  }
  return done()
}

export function startTyping(member: Member, typingHz: number): void {
  const meanMs = 1000 / typingHz
  const text = member.ydoc.getText('t')
  const ping = member.ydoc.getMap<Ping>('ping')
  const keystroke = (): void => {
    member.sent += 1
    member.ydoc.transact(() => {
      text.insert(Math.floor(Math.random() * (text.length + 1)), ALPHABET[member.sent % ALPHABET.length] as string)
      ping.set(`w${member.index}`, { seq: member.sent, t: performance.now() })
    })
    member.provider.awareness?.setLocalStateField('cursor', { head: member.sent })
    member.timer = setTimeout(keystroke, meanMs * (0.5 + Math.random()))
  }
  member.timer = setTimeout(keystroke, meanMs * Math.random())
}

export function stopTyping(rooms: Room[]): void {
  for (const room of rooms) for (const member of room.members) clearTimeout(member.timer)
}

export function destroy(rooms: Room[]): void {
  for (const room of rooms) {
    for (const member of room.members) {
      clearTimeout(member.timer)
      member.provider.destroy()
      member.socket.destroy()
      member.ydoc.destroy()
    }
  }
}

/** What is wrong with one document right now, if anything: people disagree, or characters are missing. */
export function problemsWith(room: Room): string[] {
  const typed = room.members.reduce((sum, member) => sum + member.sent, 0)
  const texts = room.members.map((member) => member.ydoc.getText('t').toJSON())
  const problems: string[] = []
  if (new Set(texts).size > 1) problems.push(`people on ${room.id} do not see the same text`)
  if (texts.some((text) => text.length !== typed)) {
    problems.push(`${room.id}: ${typed} characters were typed, people see ${[...new Set(texts.map((text) => text.length))].join('/')}`)
  }
  return problems
}

export async function waitForConvergence(rooms: Room[], timeoutMs: number): Promise<string[]> {
  const deadline = Date.now() + timeoutMs
  let problems = rooms.flatMap(problemsWith)
  while (problems.length > 0 && Date.now() < deadline) {
    await sleep(250)
    problems = rooms.flatMap(problemsWith)
  }
  return problems
}
