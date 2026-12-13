import { addressFlag, collectFlags, numberFlag, UsageError } from './options.js'

/** Command-line options for scripts/chaos.ts. */

export const CHAOS_SCENARIOS = ['kill-node', 'drain-node', 'restart-redis', 'stop-postgres'] as const
export type ChaosScenario = (typeof CHAOS_SCENARIOS)[number]

export interface ChaosOptions {
  sync: string
  origin: string
  /** The docker compose project to break. Never the real one. */
  project: string
  scenarios: ChaosScenario[]
  documents: number
  clientsPerDocument: number
  outageSeconds: number
}

/** The project name `compose.yaml` pins for the real development stack. Chaos refuses to touch it. */
export const PROTECTED_PROJECT = 'collab-editor'

export const CHAOS_USAGE = `usage: tsx --env-file=<the stack's .env> scripts/chaos.ts --sync <ws://host:port> --origin <http://host:port> --project <compose project> --confirm-disposable [options]

  --scenario NAME            ${CHAOS_SCENARIOS.join(' | ')} | all  (default all)
  --documents N              documents with people typing in them (default 20)
  --clients N                people per document, one of whom types (default 3)
  --outage-seconds N         how long the broken thing stays broken (default 8)
  --confirm-disposable       REQUIRED. This kills containers and signs its own tickets (from TICKET_SIGNING_SEED
                             in the environment): use it on a throwaway stack only.`

const VALUE_FLAGS = new Set(['--sync', '--origin', '--project', '--scenario', '--documents', '--clients', '--outage-seconds'])

export function parseChaosOptions(argv: readonly string[]): ChaosOptions {
  const given = collectFlags(argv, VALUE_FLAGS)
  if (!given.has('--confirm-disposable')) {
    throw new UsageError('refusing to run without --confirm-disposable (this kills containers and writes documents)')
  }
  const project = given.get('--project')
  if (project === undefined || project === '') throw new UsageError('--project is required (the compose project to break)')
  if (project === PROTECTED_PROJECT) throw new UsageError(`refusing to run against "${PROTECTED_PROJECT}": that is the real development stack. Use a throwaway project.`)
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(project)) throw new UsageError(`--project must look like a compose project name, not "${project}"`)

  const name = given.get('--scenario') ?? 'all'
  const scenarios: ChaosScenario[] =
    name === 'all' ? [...CHAOS_SCENARIOS] : (CHAOS_SCENARIOS as readonly string[]).includes(name) ? [name as ChaosScenario] : []
  if (scenarios.length === 0) throw new UsageError(`--scenario must be one of ${CHAOS_SCENARIOS.join(', ')} or all, not "${name}"`)

  return {
    sync: addressFlag(given.get('--sync'), '--sync', ['ws:', 'wss:']),
    origin: addressFlag(given.get('--origin'), '--origin', ['http:', 'https:']),
    project,
    scenarios,
    documents: numberFlag(given, '--documents', 20, 2, 500),
    clientsPerDocument: numberFlag(given, '--clients', 3, 2, 50),
    outageSeconds: numberFlag(given, '--outage-seconds', 8, 2, 120),
  }
}
