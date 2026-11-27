import { randomUUID } from 'node:crypto'

import * as Y from 'yjs'
import { afterEach, describe, expect, it } from 'vitest'

import { startTestApp, type TestApp } from './helpers/app.js'
import { connectClient, waitFor, withTimeout, type TestClient } from './helpers/client.js'
import { FlakyProxy } from './helpers/proxy.js'

/**
 * REAL-STACK CONVERGENCE FUZZ.
 *
 * Several real providers edit one document through a real server (real WebSockets, real
 * Postgres). Each client reaches the server through its own proxy that the test can cut:
 * at random, clients edit, lose the network (and keep editing offline), and get it back.
 * At the end everything must have converged to ONE document, that document must contain
 * every edit ever made, and it must be what ended up in the database.
 *
 * Reproduce a failure:  FUZZ_SEED=1234 pnpm --filter @collab/sync test -- fuzz
 * Run more seeds:       FUZZ_RUNS=100   pnpm --filter @collab/sync test -- fuzz
 */

function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const seeds = process.env.FUZZ_SEED
  ? [Number(process.env.FUZZ_SEED)]
  : Array.from({ length: Number(process.env.FUZZ_RUNS ?? 8) }, (_, i) => 1000 + i)

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

let app: TestApp | undefined
const clients: TestClient[] = []
const proxies: FlakyProxy[] = []

afterEach(async () => {
  clients.splice(0).forEach((c) => c.destroy())
  await Promise.all(proxies.splice(0).map((p) => p.close()))
  await app?.stop()
  app = undefined
})

describe('convergence through the real server, with real network partitions', () => {
  it.each(seeds)('seed %i: 4 clients, random edits, random connection drops', async (seed) => {
    const rng = mulberry32(seed)
    const pick = <T>(items: T[]): number => Math.floor(rng() * items.length)

    app = await startTestApp()
    const id = randomUUID()
    for (let i = 0; i < 4; i++) {
      const proxy = await FlakyProxy.start(app.port)
      proxies.push(proxy)
      const client = connectClient(proxy.port, id, { fastReconnect: true })
      clients.push(client)
      await withTimeout(client.synced, 5000, `client ${i} first sync`)
    }

    // Ground truth: a document that receives every update any client ever produces. If the
    // server or the network dropped or duplicated anything, the final text would differ.
    const truth = new Y.Doc()
    clients.forEach((c) => c.ydoc.on('update', (update: Uint8Array) => Y.applyUpdate(truth, update)))

    let drops = 0
    for (let step = 0; step < 100; step++) {
      const i = pick(clients)
      const text = (clients[i] as TestClient).ydoc.getText('scratch')
      const proxy = proxies[i] as FlakyProxy
      const roll = rng()

      if (roll < 0.5) {
        text.insert(Math.floor(rng() * (text.length + 1)), `<${step}>`)
      } else if (roll < 0.65 && text.length > 0) {
        text.delete(Math.floor(rng() * text.length), 1 + Math.floor(rng() * 4))
      } else if (roll < 0.78) {
        proxy.sever() // the network drops; the client keeps editing offline
        drops++
      } else if (roll < 0.9) {
        proxy.restore() // the network returns; the provider must notice and reconnect by itself
      } else {
        await sleep(Math.floor(rng() * 30))
      }
    }

    // Heal every partition, then wait for the whole system to go quiet.
    proxies.forEach((p) => p.restore())
    const text = (c: TestClient) => c.ydoc.getText('scratch').toJSON()
    await waitFor(
      () => clients.every((c) => text(c) === text(clients[0] as TestClient) && !c.provider.hasUnsyncedChanges),
      { timeoutMs: 20_000, message: `all clients to converge and be acknowledged (seed ${seed}, ${drops} drops)` },
    )

    const converged = text(clients[0] as TestClient)
    expect(converged).toBe(truth.getText('scratch').toJSON()) // nothing lost, nothing duplicated

    // A client that joins now (directly, not via a proxy) gets the same document from the server.
    const latecomer = connectClient(app.port, id)
    clients.push(latecomer)
    await withTimeout(latecomer.synced, 5000, 'latecomer sync')
    await waitFor(() => text(latecomer) === converged, { message: 'a late joiner to receive the document' })

    // And it is what reaches the database once the server shuts down gracefully.
    const running = app
    await running.app.shutdown('fuzz end')
    const stored = new Y.Doc()
    Y.applyUpdate(stored, (await running.store.load(id)) as Uint8Array)
    expect(stored.getText('scratch').toJSON()).toBe(converged)
  })
})
