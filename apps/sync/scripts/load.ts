/**
 * LOAD TEST for the sync tier. Run it against a THROWAWAY stack (see `USAGE` and docs/runbooks/load-and-chaos.md).
 *
 * What it does: opens many real Hocuspocus clients (the same library the web app uses, each on its own
 * WebSocket through the router), has some of them type, and measures how long a keystroke takes to reach
 * everyone else on the same document. When the typing stops it checks the thing that matters most:
 * every client on a document ended up with the SAME text, and it has exactly as many characters as were
 * typed. "Fast" means nothing if an edit was lost.
 *
 * What it does not do: it runs on one machine, in one Node process, usually next to the servers it is
 * testing. The report says how busy the generator itself was, because a generator that cannot keep up
 * makes the SERVERS look slow. Read the numbers as "this much, on this laptop", not as a capacity promise.
 */
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'

import { containersOf, nodeStatus, sampleDocker, syncNodes, type NodeStatus, type Usage } from './load/docker.js'
import { createMetrics, destroy, everyoneIn, openFleet, openMember, startTyping, stopTyping, total, waitForConvergence, waitUntil } from './load/fleet.js'
import { parseLoadOptions, USAGE, UsageError, type LoadOptions } from './load/options.js'
import { describeSummary, summarize } from './load/stats.js'
import { createTicketMinter } from './load/tickets.js'

/** If the generator's own event loop stalls longer than this (99th percentile), its numbers cannot be trusted. */
const GENERATOR_LAG_LIMIT_MS = 30

async function main(): Promise<number> {
  let options: LoadOptions
  try {
    options = parseLoadOptions(process.argv.slice(2))
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`${error.message}\n\n${USAGE}`)
      return 2
    }
    throw error
  }
  const seed = process.env.TICKET_SIGNING_SEED
  if (seed === undefined || seed === '') {
    console.error("TICKET_SIGNING_SEED is not set. Run with the throwaway stack's .env: tsx --env-file=<its .env> scripts/load.ts ...")
    return 2
  }
  const minter = await createTicketMinter(seed)
  const metrics = createMetrics()

  const connections = options.documents * options.clientsPerDocument
  console.log(
    `Load: ${options.scenario}, ${options.documents} document(s) x ${options.clientsPerDocument} people (${options.writersPerDocument} typing at ~${options.typingHz}/s) = ${connections} connections -> ${options.sync}`,
  )
  console.log(`      warm-up ${options.warmupSeconds}s, measured ${options.durationSeconds}s, client batching ${options.flushDelayMs}ms\n`)

  const containers = options.dockerProject === undefined ? [] : await containersOf(options.dockerProject)
  const nodes = syncNodes(containers)
  const usage = new Map<string, Usage>()
  const stopSampling = { value: false }
  const sampler =
    containers.length > 0
      ? sampleDocker(
          containers.map((c) => c.name),
          usage,
          stopSampling,
          () => metrics.measuring,
        )
      : Promise.resolve()

  const loop = monitorEventLoopDelay({ resolution: 10 })
  loop.enable()

  // People arrive gradually, as they would: one room at a time, at the chosen pace.
  const rooms = await openFleet(options, options, minter, metrics)
  const everyone = everyoneIn(rooms)
  await waitUntil(() => everyone.every((m) => m.syncedAt !== undefined), 30_000, 100)
  const synced = everyone.filter((m) => m.syncedAt !== undefined).length
  console.log(`Connected: ${synced}/${everyone.length} people have the document`)

  const placement = (await Promise.all(nodes.map(async (c) => [c.service, await nodeStatus(c.name)] as const))).filter(
    (entry): entry is readonly [string, NodeStatus] => entry[1] !== undefined,
  )
  if (placement.length > 0) console.log(`Placement: ${placement.map(([service, s]) => `${service} holds ${s.documents} documents / ${s.connections} connections`).join(', ')}`)

  for (const member of everyone) if (member.writer) startTyping(member, options.typingHz)
  await sleep(options.warmupSeconds * 1000)
  loop.reset()
  metrics.measuring = true
  const measureStart = performance.now()
  await sleep(options.durationSeconds * 1000)
  metrics.measuring = false
  const measuredSeconds = (performance.now() - measureStart) / 1000
  const generatorLagP99 = loop.percentile(99) / 1e6
  loop.disable()
  stopTyping(rooms)

  const typed = everyone.reduce((sum, m) => sum + m.sent, 0)
  const problems = await waitForConvergence(rooms, 30_000)

  // A person who arrives afterwards must see exactly what the others see.
  const sample = rooms.slice(0, Math.min(rooms.length, 10))
  const late = sample.map((room) => ({ room, joiner: openMember({ id: room.id, members: [] }, 99, false, options, minter, metrics) }))
  await waitUntil(() => late.every(({ joiner }) => joiner.syncedAt !== undefined), 15_000, 100)
  const lateProblems: string[] = []
  for (const { room, joiner } of late) {
    if (joiner.syncedAt === undefined) lateProblems.push(`${room.id}: a late joiner never got the document`)
    else if (joiner.ydoc.getText('t').toJSON() !== room.members[0]?.ydoc.getText('t').toJSON()) lateProblems.push(`${room.id}: a late joiner sees different text`)
  }

  metrics.tearingDown = true
  stopSampling.value = true
  destroy([...rooms, ...late.map(({ joiner }) => ({ id: '', members: [joiner] }))])
  await sampler

  // --- report ---
  const latency = summarize(metrics.latencyMs)
  const connect = summarize(metrics.connectMs)
  const closes = total(metrics.closes)
  const authFailures = total(metrics.authFailures)
  console.log(`\nTyped ${typed} characters in total; ${metrics.latencyMs.length} deliveries measured over ${measuredSeconds.toFixed(0)}s (~${(metrics.latencyMs.length / measuredSeconds).toFixed(0)}/s)`)
  console.log(`Time for a keystroke to reach another person: ${describeSummary(latency)}`)
  console.log(`Time to connect and get the document:         ${describeSummary(connect)}`)
  console.log(`The generator's own event-loop stall, p99:    ${generatorLagP99.toFixed(1)}ms (limit ${GENERATOR_LAG_LIMIT_MS}ms)`)
  if (usage.size > 0) {
    console.log('\nContainers during the measured window (CPU% is of ONE core; 100% = one core busy):')
    for (const [name, u] of [...usage.entries()].sort()) {
      const avg = u.cpu.reduce((a, b) => a + b, 0) / Math.max(1, u.cpu.length)
      console.log(`  ${name.padEnd(28)} cpu avg ${avg.toFixed(0).padStart(3)}%  peak ${Math.max(...u.cpu).toFixed(0).padStart(3)}%   memory peak ${Math.max(...u.memMiB).toFixed(0)} MiB`)
    }
  }

  const generatorOk = generatorLagP99 <= GENERATOR_LAG_LIMIT_MS
  const results: Array<[boolean, string]> = [
    [synced === everyone.length, `every person got the document (${synced}/${everyone.length})`],
    [closes === 0, `no connection was closed by the server during the run (${closes}${closes > 0 ? `: ${[...metrics.closes].map(([k, v]) => `${k} x${v}`).join(', ')}` : ''})`],
    [authFailures === 0, `no ticket was refused (${authFailures})`],
    [problems.length === 0, `everyone on every document ended with the same text, with every typed character (${problems.length} problems)`],
    [lateProblems.length === 0, `a person arriving afterwards sees the same text (${sample.length} documents checked)`],
    [latency !== null && latency.p95 <= options.sloP95Ms, `95% of keystrokes arrived within ${options.sloP95Ms}ms${latency === null ? ' (nothing was measured)' : ` (p95 ${latency.p95.toFixed(1)}ms)`}`],
    [generatorOk, `the load generator itself kept up${generatorOk ? '' : ' (it did NOT: the delays above include its own stalls, so this run proves nothing)'}`],
  ]
  console.log('')
  for (const [ok, text] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${text}`)
  for (const problem of [...problems, ...lateProblems].slice(0, 10)) console.log(`      - ${problem}`)
  const failed = results.filter(([ok]) => !ok).length
  console.log(failed === 0 ? '\nResult: PASS' : `\nResult: FAIL (${failed} check${failed === 1 ? '' : 's'})`)
  return failed === 0 ? 0 : 1
}

process.on('unhandledRejection', (error) => {
  console.error('unexpected error:', error)
  process.exit(1)
})
process.exit(await main())
