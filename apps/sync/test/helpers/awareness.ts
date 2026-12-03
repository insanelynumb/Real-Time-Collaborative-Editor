import type { TestClient } from './client.js'

/**
 * Forging awareness (presence) messages, the way a hostile client would.
 *
 * The protocol has no ownership: an awareness message is just a list of (client id, clock, JSON
 * state) entries and the server relays whatever it gets. A real browser only ever names its own
 * client, so to test what the server does about everything ELSE the tests have to write the bytes
 * by hand and push them through a real, authenticated connection.
 *
 *   frame  = varString(document name) · varUint(1 = Awareness) · varBytes(update)
 *   update = varUint(count) · count × ( varUint(client id) · varUint(clock) · varString(JSON state) )
 *
 * A varUint is 7 bits per byte, least significant first, high bit set on every byte but the last.
 */

function varUint(value: number): number[] {
  const bytes: number[] = []
  let rest = value
  while (rest > 0x7f) {
    bytes.push(0x80 | (rest & 0x7f))
    rest = Math.floor(rest / 128)
  }
  bytes.push(rest)
  return bytes
}

function varBytes(bytes: Uint8Array): number[] {
  return [...varUint(bytes.length), ...bytes]
}

const varString = (text: string): number[] => varBytes(new TextEncoder().encode(text))

export interface ForgedEntry {
  clientId: number
  /** Must exceed the clock the server already holds for that client, or the entry is ignored as stale. */
  clock: number
  /** `null` is "this client left": a removal. */
  state: unknown
}

export function forgeAwarenessFrame(documentName: string, entries: ForgedEntry[]): Uint8Array {
  const update = [
    ...varUint(entries.length),
    ...entries.flatMap(({ clientId, clock, state }) => [
      ...varUint(clientId),
      ...varUint(clock),
      ...varString(JSON.stringify(state)),
    ]),
  ]
  return Uint8Array.from([...varString(documentName), ...varUint(1), ...varBytes(Uint8Array.from(update))])
}

/** Push raw bytes through a client's authenticated WebSocket. */
export function sendRaw(client: TestClient, frame: Uint8Array): void {
  client.provider.configuration.websocketProvider.send(frame)
}

/** What `observer` currently believes about the person using `subject`'s Y.Doc (undefined if nothing). */
export function presenceOf(observer: TestClient, subject: TestClient): Record<string, unknown> | undefined {
  return observer.provider.awareness?.getStates().get(subject.ydoc.clientID)
}
