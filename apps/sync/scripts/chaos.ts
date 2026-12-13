/**
 * CHAOS TEST: break things in a THROWAWAY stack while people are typing, and check what must survive.
 *
 *   kill-node      `docker kill` the sync node that holds the most documents (a crash: no goodbye)
 *   drain-node     `docker stop` it (a deploy: the node says goodbye and clients move at once)
 *   restart-redis  stop Redis, then start it
 *   stop-postgres  stop Postgres, then start it
 *
 * In every scenario the same promises are checked: nobody lost an edit (everyone ends with the same text
 * and exactly as many characters as were typed), people who were cut off got back in, and nothing was
 * served that should have been refused. The two scenarios that can lose data in principle (a crash, and a
 * database outage) end with the strongest check there is: after the dust settles EVERY sync node is killed
 * and started again, so nothing is in memory anywhere, and a brand-new person must still see all the text.
 * That text can only have come from Postgres.
 *
 * Run it only against a stack you can throw away (see docs/runbooks/load-and-chaos.md).
 */
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'

import { CHAOS_USAGE, parseChaosOptions, type ChaosOptions, type ChaosScenario } from './load/chaos-options.js'
import { containersOf, docker, nodeStatus, syncNodes, type Container } from './load/docker.js'
import { createMetrics, destroy, everyoneIn, openFleet, openMember, startTyping, stopTyping, total, waitForConvergence, waitUntil, type ClientOptions, type Member, type Metrics, type Room } from './load/fleet.js'
import { UsageError } from './load/options.js'
import { describeSummary, summarize } from './load/stats.js'
import { createTicketMinter, type TicketMinter } from './load/tickets.js'

/** My own budget (the project never set one): a person cut off by a node dying should be back within this. */
const RECOVERY_BUDGET_MS = 15_000
/** Saves happen 2 s after the last edit and at most 10 s after the first unsaved one; wait out the longer. */
const SAVE_WINDOW_MS = 15_000

interface Context {
  options: ChaosOptions
  /** How the simulated people connect: like the web app, including its 100 ms batching of outgoing messages. */
  client: ClientOptions
  minter: TicketMinter
  containers: Container[]
}
interface Check {
  ok: boolean
  text: string
}
interface Outcome {
  name: ChaosScenario
  checks: Check[]
  notes: string[]
}

// --- looking after the stack ---------------------------------------------------------------------

function containerFor(ctx: Context, service: string): Container {
  const found = ctx.containers.find((c) => c.service === service)
  if (found === undefined) throw new Error(`the project "${ctx.options.project}" has no "${service}" container`)
  return found
}

async function healthOf(name: string): Promise<string> {
  return docker('inspect', '-f', '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}', name)
}

async function waitHealthy(name: string, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const state = await healthOf(name).catch(() => 'missing')
    if (state === 'healthy' || state === 'running') return
    await sleep(500)
  }
  throw new Error(`${name} did not become healthy within ${timeoutMs / 1000}s`)
}

/** Every sync node answers, and is linked to Redis (so it will accept new documents). */
async function waitNodesReady(ctx: Context, timeoutMs = 90_000): Promise<void> {
  const nodes = syncNodes(ctx.containers)
  const ready = async (): Promise<boolean> => (await Promise.all(nodes.map((n) => nodeStatus(n.name)))).every((s) => s !== undefined && s.fanout === 'up' && !s.draining)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await ready()) return
    await sleep(500)
  }
  throw new Error('the sync nodes did not all become ready')
}

/** Start whatever is stopped and wait until the whole stack is usable again. */
async function restoreAll(ctx: Context): Promise<void> {
  for (const c of ctx.containers) await docker('start', c.name)
  for (const service of ['postgres', 'redis', 'api']) await waitHealthy(containerFor(ctx, service).name)
  await waitNodesReady(ctx)
  await waitHealthy(containerFor(ctx, 'sync-router').name)
}

// --- the people ----------------------------------------------------------------------------------

async function startFleet(ctx: Context, metrics: Metrics): Promise<Room[]> {
  const rooms = await openFleet(
    { documents: ctx.options.documents, clientsPerDocument: ctx.options.clientsPerDocument, writersPerDocument: 1, connectsPerSecond: 100 },
    ctx.client,
    ctx.minter,
    metrics,
  )
  const everyone = everyoneIn(rooms)
  if (!(await waitUntil(() => everyone.every((m) => m.syncedAt !== undefined), 30_000))) throw new Error('the people did not all get their documents before the test even started')
  for (const member of everyone) if (member.writer) startTyping(member, 4)
  return rooms
}

const textOf = (member: Member | undefined): string => member?.ydoc.getText('t').toJSON() ?? ''

/**
 * Watch who loses their connection after `since` and how long each takes to be back in sync. Runs until
 * everyone who dropped is back (and at least `settleMs` have passed, so late droppers are not missed) or the timeout.
 * Two durations per person: how long until they were cut off (a polite shutdown takes a moment to begin),
 * and how long they then spent without the document, which is what they feel.
 */
async function watchRecovery(
  members: Member[],
  since: number,
  timeoutMs: number,
  settleMs = 3000,
): Promise<{ affected: number; cutOffMs: number[]; offlineMs: number[]; stuck: number }> {
  const droppedAt = new Map<Member, number>()
  const backAt = new Map<Member, number>()
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const now = performance.now()
    for (const member of members) {
      if (!member.inSync) {
        if (!droppedAt.has(member)) droppedAt.set(member, now)
        backAt.delete(member)
      } else if (droppedAt.has(member) && !backAt.has(member)) {
        backAt.set(member, now)
      }
    }
    if (now - since > settleMs && [...droppedAt.keys()].every((member) => backAt.has(member))) break
    await sleep(50)
  }
  return {
    affected: droppedAt.size,
    cutOffMs: [...droppedAt.values()].map((t) => t - since),
    offlineMs: [...backAt].map(([member, t]) => t - (droppedAt.get(member) ?? t)),
    stuck: droppedAt.size - backAt.size,
  }
}

/** How many of these documents are open on exactly one node, and how many on more than one. */
async function placementOf(ctx: Context, rooms: Room[]): Promise<{ one: number; several: number; none: number }> {
  const nodes = syncNodes(ctx.containers)
  const tally = { one: 0, several: 0, none: 0 }
  for (const room of rooms) {
    const holders = (await Promise.all(nodes.map((n) => nodeStatus(n.name, room.id)))).filter((s) => s?.loaded === true).length
    if (holders === 1) tally.one += 1
    else if (holders === 0) tally.none += 1
    else tally.several += 1
  }
  return tally
}

/**
 * The strongest durability check: take everyone away, kill EVERY sync node, start them again (so nothing is
 * in memory anywhere), then a brand-new person opens each document and must see exactly the text the others had.
 */
async function verifyDurable(ctx: Context, rooms: Room[], metrics: Metrics): Promise<{ checked: number; problems: string[] }> {
  const sample = rooms.slice(0, Math.min(rooms.length, 20))
  const expected = new Map(sample.map((room) => [room.id, textOf(room.members[0])] as const))
  await sleep(SAVE_WINDOW_MS)
  metrics.tearingDown = true
  destroy(rooms)
  const nodes = syncNodes(ctx.containers)
  for (const node of nodes) await docker('kill', node.name)
  for (const node of nodes) await docker('start', node.name)
  await waitNodesReady(ctx)

  const freshMetrics = createMetrics()
  const fresh = sample.map((room) => ({ room, member: openMember({ id: room.id, members: [] }, 0, false, ctx.client, ctx.minter, freshMetrics) }))
  await waitUntil(() => fresh.every(({ member }) => member.syncedAt !== undefined), 30_000, 100)
  const problems: string[] = []
  for (const { room, member } of fresh) {
    const want = expected.get(room.id) ?? ''
    if (want.length === 0) problems.push(`${room.id}: nobody typed anything, so there is nothing to verify`)
    else if (member.syncedAt === undefined) problems.push(`${room.id}: could not be opened after the restart`)
    else if (textOf(member) !== want) problems.push(`${room.id}: after the restart it has ${textOf(member).length} characters, the people had ${want.length}`)
  }
  freshMetrics.tearingDown = true
  destroy(fresh.map(({ member }) => ({ id: '', members: [member] })))
  return { checked: sample.length, problems }
}

// --- the scenarios -----------------------------------------------------------------------------------

async function nodeOutage(ctx: Context, mode: 'kill' | 'drain'): Promise<Outcome> {
  const name: ChaosScenario = mode === 'kill' ? 'kill-node' : 'drain-node'
  const nodes = syncNodes(ctx.containers)
  if (nodes.length < 2) throw new Error('this scenario needs at least two sync nodes')
  const metrics = createMetrics()
  const rooms = await startFleet(ctx, metrics)
  const members = everyoneIn(rooms)
  await sleep(4000)

  const states = await Promise.all(nodes.map(async (n) => [n, await nodeStatus(n.name)] as const))
  const [victim, victimState] = states.reduce((best, current) => ((current[1]?.documents ?? 0) > (best[1]?.documents ?? 0) ? current : best))
  const notes = [`${victim.service} held ${victimState?.documents ?? '?'} of ${rooms.length} documents (${victimState?.connections ?? '?'} connections) when it was ${mode === 'kill' ? 'killed' : 'stopped'}`]

  const t0 = performance.now()
  const action = mode === 'kill' ? docker('kill', victim.name) : docker('stop', '--time', '30', victim.name)
  const [recovery] = await Promise.all([watchRecovery(members, t0, 90_000), action])
  const summary = summarize(recovery.offlineMs)
  notes.push(`${recovery.affected} people lost their connection; cut off after ${describeSummary(summarize(recovery.cutOffMs))}`)
  notes.push(`time each then spent without the document: ${describeSummary(summary)}`)

  await sleep(ctx.options.outageSeconds * 1000) // keep typing with one node fewer
  await docker('start', victim.name)
  await waitNodesReady(ctx)
  await sleep(5000)
  stopTyping(rooms)
  const problems = await waitForConvergence(rooms, 30_000)
  const placement = await placementOf(ctx, rooms)
  notes.push(`afterwards: ${placement.one} documents open on one node, ${placement.several} on several, ${placement.none} on none`)

  const checks: Check[] = [
    { ok: recovery.affected > 0, text: `the ${mode === 'kill' ? 'crash' : 'stop'} really cut people off (${recovery.affected} people)` },
    { ok: recovery.stuck === 0, text: `everyone who was cut off got back in (${recovery.affected - recovery.stuck}/${recovery.affected})` },
    { ok: summary !== null && summary.p95 <= RECOVERY_BUDGET_MS, text: `95% of them were back within ${RECOVERY_BUDGET_MS / 1000}s of losing the connection${summary === null ? '' : ` (p95 ${(summary.p95 / 1000).toFixed(1)}s, slowest ${(summary.max / 1000).toFixed(1)}s)`}` },
    { ok: problems.length === 0, text: `no edit was lost: everyone ended with the same text and every typed character (${problems.length} problems)` },
    { ok: placement.several === 0, text: `no document ended up open on two nodes (${placement.several})` },
    { ok: total(metrics.authFailures) === 0, text: `no ticket was refused (${total(metrics.authFailures)})` },
  ]
  for (const problem of problems.slice(0, 5)) notes.push(`problem: ${problem}`)

  if (mode === 'kill') {
    const durable = await verifyDurable(ctx, rooms, metrics)
    checks.push({ ok: durable.problems.length === 0, text: `after killing EVERY node, a new person still sees all the text (${durable.checked} documents; the text came from Postgres)` })
    for (const problem of durable.problems.slice(0, 5)) notes.push(`problem: ${problem}`)
  } else {
    metrics.tearingDown = true
    destroy(rooms)
  }
  return { name, checks, notes }
}

/** Redis or Postgres: stop it while people type, start it again. `service` says which. */
async function dependencyOutage(ctx: Context, service: 'redis' | 'postgres'): Promise<Outcome> {
  const name: ChaosScenario = service === 'redis' ? 'restart-redis' : 'stop-postgres'
  const target = containerFor(ctx, service)
  const metrics = createMetrics()
  const rooms = await startFleet(ctx, metrics)
  await sleep(4000)

  const readers = rooms.flatMap((room) => room.members.filter((m) => !m.writer))
  const seenBefore = readers.reduce((sum, m) => sum + textOf(m).length, 0)
  const closesBefore = total(metrics.closes)

  await docker('stop', target.name)
  if (service === 'redis') {
    // Known gap, left open: a connection that arrives in the instant before a node has noticed its Redis link is
    // gone can hang (up to the client's 30 s no-messages timer). Once the node knows, it refuses at once, which
    // is what this scenario checks, so wait for the nodes to notice before probing.
    const noticed = async (): Promise<boolean> => (await Promise.all(syncNodes(ctx.containers).map((n) => nodeStatus(n.name)))).every((s) => s?.fanout === 'down')
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline && !(await noticed())) await sleep(250)
  }
  const probeMetrics = createMetrics()
  const probe = openMember({ id: randomUUID(), members: [] }, 0, false, ctx.client, ctx.minter, probeMetrics)
  await sleep(ctx.options.outageSeconds * 1000)
  const seenDuring = readers.reduce((sum, m) => sum + textOf(m).length, 0) - seenBefore
  const closesDuringOutage = total(metrics.closes) - closesBefore
  const probeSyncedDuringOutage = probe.syncedAt !== undefined
  const states = await Promise.all(syncNodes(ctx.containers).map((n) => nodeStatus(n.name)))

  // Start watching BEFORE the thing returns: the reconnections can be over by the time its health check passes.
  const returnedAt = performance.now()
  const watching = watchRecovery(everyoneIn(rooms), returnedAt, 90_000, service === 'redis' ? 15_000 : 3000)
  await docker('start', target.name)
  await waitHealthy(target.name)
  const backAt = performance.now()
  // When Redis returns, a node cannot know what access changes it missed while it was deaf, so it closes every
  // connection once and makes people re-authenticate (ADR 0009). That happens after the node has re-subscribed
  // and waited a moment. Postgres coming back should disturb nobody.
  const [reconnect] = await Promise.all([watching, waitUntil(() => probe.syncedAt !== undefined, 60_000, 100)])
  const newDocMs = probe.syncedAt === undefined ? undefined : probe.syncedAt - backAt
  await waitNodesReady(ctx)
  await sleep(5000)
  stopTyping(rooms)
  const problems = await waitForConvergence(rooms, 30_000)

  const notes = [
    `while ${service} was down the nodes reported: ${states.map((s) => `${s?.node ?? '?'} fanout=${s?.fanout ?? '?'}`).join(', ')}`,
    `people received ${seenDuring} new characters during the ${ctx.options.outageSeconds}s outage`,
    `when ${service} came back, ${reconnect.affected} people were disconnected${reconnect.affected > 0 ? `, and spent ${describeSummary(summarize(reconnect.offlineMs))} without the document` : ''}`,
    newDocMs === undefined
      ? 'a brand-new document never opened after the restart'
      : `a brand-new document opened ${(newDocMs / 1000).toFixed(1)}s after ${service} was back; before that it was turned away ${total(probeMetrics.closes)} time(s): ${[...probeMetrics.closes].map(([k, v]) => `${k} x${v}`).join(', ') || 'never'}`,
  ]
  for (const problem of problems.slice(0, 5)) notes.push(`problem: ${problem}`)

  const checks: Check[] = [
    { ok: closesDuringOutage === 0, text: `documents that were already open stayed connected the whole time ${service} was down (${closesDuringOutage} closed)` },
    { ok: seenDuring > 0, text: `people kept receiving each other's edits during the outage (${seenDuring} characters)` },
    service === 'redis'
      ? { ok: reconnect.affected > 0 && reconnect.stuck === 0, text: `when the link returned, everyone was made to re-authenticate once and all got back in (${reconnect.affected - reconnect.stuck}/${reconnect.affected})` }
      : { ok: reconnect.affected === 0, text: `nobody was disturbed when the database came back (${reconnect.affected} disconnected)` },
    { ok: !probeSyncedDuringOutage, text: `a brand-new document was refused while ${service} was down, not opened half-working` },
    { ok: newDocMs !== undefined && newDocMs <= 30_000, text: `once ${service} was back, a new document opened within 30s${newDocMs === undefined ? '' : ` (${(newDocMs / 1000).toFixed(1)}s)`}` },
    { ok: problems.length === 0, text: `no edit was lost: everyone ended with the same text and every typed character (${problems.length} problems)` },
    { ok: total(metrics.authFailures) === 0, text: `no ticket was refused (${total(metrics.authFailures)})` },
  ]

  probeMetrics.tearingDown = true
  destroy([{ id: '', members: [probe] }])
  if (service === 'postgres') {
    const durable = await verifyDurable(ctx, rooms, metrics)
    checks.push({ ok: durable.problems.length === 0, text: `edits typed DURING the database outage were saved once it returned: after killing every node, a new person sees all the text (${durable.checked} documents)` })
    for (const problem of durable.problems.slice(0, 5)) notes.push(`problem: ${problem}`)
  } else {
    metrics.tearingDown = true
    destroy(rooms)
  }
  return { name, checks, notes }
}

// --- main ------------------------------------------------------------------------------------------------

async function main(): Promise<number> {
  let options: ChaosOptions
  try {
    options = parseChaosOptions(process.argv.slice(2))
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`${error.message}\n\n${CHAOS_USAGE}`)
      return 2
    }
    throw error
  }
  const seed = process.env.TICKET_SIGNING_SEED
  if (seed === undefined || seed === '') {
    console.error("TICKET_SIGNING_SEED is not set. Run with the throwaway stack's .env: tsx --env-file=<its .env> scripts/chaos.ts ...")
    return 2
  }
  const containers = await containersOf(options.project)
  if (containers.length === 0) {
    console.error(`no containers found for the compose project "${options.project}"`)
    return 2
  }
  const ctx: Context = { options, client: { sync: options.sync, origin: options.origin, flushDelayMs: 100 }, minter: await createTicketMinter(seed), containers }

  console.log(`Chaos: ${options.scenarios.join(', ')} on project "${options.project}" (${options.documents} documents x ${options.clientsPerDocument} people, outages of ${options.outageSeconds}s)\n`)
  await restoreAll(ctx)

  const outcomes: Outcome[] = []
  for (const scenario of options.scenarios) {
    console.log(`--- ${scenario}`)
    let outcome: Outcome
    try {
      outcome =
        scenario === 'kill-node'
          ? await nodeOutage(ctx, 'kill')
          : scenario === 'drain-node'
            ? await nodeOutage(ctx, 'drain')
            : await dependencyOutage(ctx, scenario === 'restart-redis' ? 'redis' : 'postgres')
    } catch (error) {
      outcome = { name: scenario, checks: [{ ok: false, text: `the scenario could not run: ${error instanceof Error ? error.message : String(error)}` }], notes: [] }
    }
    for (const note of outcome.notes) console.log(`    ${note}`)
    for (const check of outcome.checks) console.log(`${check.ok ? 'PASS' : 'FAIL'}  ${check.text}`)
    console.log('')
    outcomes.push(outcome)
    await restoreAll(ctx) // leave the stack whole for the next scenario, whatever happened
  }

  const failed = outcomes.flatMap((o) => o.checks).filter((c) => !c.ok).length
  console.log(failed === 0 ? 'Result: PASS' : `Result: FAIL (${failed} check${failed === 1 ? '' : 's'})`)
  return failed === 0 ? 0 : 1
}

process.on('unhandledRejection', (error) => {
  console.error('unexpected error:', error)
  process.exit(1)
})
process.exit(await main())
