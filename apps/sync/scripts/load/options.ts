/** Command-line options for scripts/load.ts, validated strictly: a typo should stop the run, not skew it. */

export type Scenario = 'spread' | 'hot'

export interface LoadOptions {
  sync: string
  origin: string
  scenario: Scenario
  documents: number
  clientsPerDocument: number
  writersPerDocument: number
  durationSeconds: number
  warmupSeconds: number
  typingHz: number
  connectsPerSecond: number
  flushDelayMs: number
  sloP95Ms: number
  dockerProject?: string
}

export class UsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UsageError'
  }
}

export const USAGE = `usage: tsx --env-file=<the stack's .env> scripts/load.ts --sync <ws://host:port> --origin <http://host:port> --confirm-disposable [options]

  --scenario spread|hot      spread: many documents, a few people each (default)
                             hot:    ONE document with many people on it
  --documents N              spread only (default 60)
  --clients N                people per document (spread 4, hot 50)
  --writers N                of those, how many type (spread 1, hot 5)
  --duration S               seconds of steady typing that are measured (default 30)
  --warmup S                 seconds of typing before measuring starts (default 5)
  --typing-hz N              keystrokes per second per typist (default 4)
  --connects-per-second N    how fast people arrive (default 40)
  --flush-delay-ms N         client-side batching; 0 measures the servers alone, the web app uses 100 (default 0)
  --slo-p95-ms N             fail the run if the 95th-percentile delay is above this (default 100)
  --docker-project NAME      also sample CPU and memory of that compose project's containers
  --confirm-disposable       REQUIRED. This tool signs its own tickets (from TICKET_SIGNING_SEED in the
                             environment) and writes documents: use it on a throwaway stack only.`

const LOAD_VALUE_FLAGS = new Set([
  '--sync',
  '--origin',
  '--scenario',
  '--documents',
  '--clients',
  '--writers',
  '--duration',
  '--warmup',
  '--typing-hz',
  '--connects-per-second',
  '--flush-delay-ms',
  '--slo-p95-ms',
  '--docker-project',
])
const SWITCHES = new Set(['--confirm-disposable'])

/** Reads `--flag value` pairs and bare switches. Anything not listed, and any flag missing its value, is an error. */
export function collectFlags(argv: readonly string[], valueFlags: ReadonlySet<string>, switches: ReadonlySet<string> = SWITCHES): Map<string, string> {
  const given = new Map<string, string>()
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i] as string
    if (switches.has(flag)) {
      given.set(flag, 'true')
    } else if (valueFlags.has(flag)) {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${flag} needs a value`)
      given.set(flag, value)
      i += 1
    } else {
      throw new UsageError(`unknown option ${flag}`)
    }
  }
  return given
}

export function numberFlag(given: Map<string, string>, flag: string, fallback: number, min: number, max: number, whole = true): number {
  const text = given.get(flag)
  if (text === undefined) return fallback
  const value = Number(text)
  if (text.trim() === '' || !Number.isFinite(value) || (whole && !Number.isInteger(value)) || value < min || value > max) {
    throw new UsageError(`${flag} must be ${whole ? 'a whole number' : 'a number'} from ${min} to ${max}, not "${text}"`)
  }
  return value
}

export function addressFlag(text: string | undefined, flag: string, schemes: readonly string[]): string {
  if (text === undefined) throw new UsageError(`${flag} is required`)
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new UsageError(`${flag} must be a URL like ${schemes[0]}//localhost:1234, not "${text}"`)
  }
  if (!schemes.includes(url.protocol)) throw new UsageError(`${flag} must start with ${schemes.join(' or ')}`)
  return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : text.replace(/\/+$/, '')
}

export function parseLoadOptions(argv: readonly string[]): LoadOptions {
  const given = collectFlags(argv, LOAD_VALUE_FLAGS)
  if (!given.has('--confirm-disposable')) {
    throw new UsageError('refusing to run without --confirm-disposable (this tool signs its own tickets and writes documents)')
  }
  const scenario = given.get('--scenario') ?? 'spread'
  if (scenario !== 'spread' && scenario !== 'hot') throw new UsageError(`--scenario must be spread or hot, not "${scenario}"`)
  if (scenario === 'hot' && given.has('--documents') && given.get('--documents') !== '1') {
    throw new UsageError('the hot scenario is ONE document; use --scenario spread for several')
  }

  const number = (flag: string, fallback: number, min: number, max: number, whole = true): number => numberFlag(given, flag, fallback, min, max, whole)
  const documents = scenario === 'hot' ? 1 : number('--documents', 60, 1, 5_000)
  const clientsPerDocument = number('--clients', scenario === 'hot' ? 50 : 4, 2, 2_000) // with one person nothing travels anywhere, so nothing would be measured
  const writersPerDocument = number('--writers', scenario === 'hot' ? 5 : 1, 1, 200)
  if (writersPerDocument > clientsPerDocument) throw new UsageError('--writers cannot be more than --clients')
  if (documents * clientsPerDocument > 20_000) throw new UsageError('that is more than 20000 connections; one load process cannot drive that')

  const dockerProject = given.get('--docker-project')
  return {
    sync: addressFlag(given.get('--sync'), '--sync', ['ws:', 'wss:']),
    origin: addressFlag(given.get('--origin'), '--origin', ['http:', 'https:']),
    scenario,
    documents,
    clientsPerDocument,
    writersPerDocument,
    durationSeconds: number('--duration', 30, 1, 3_600),
    warmupSeconds: number('--warmup', 5, 0, 600),
    typingHz: number('--typing-hz', 4, 0.1, 50, false),
    connectsPerSecond: number('--connects-per-second', 40, 1, 2_000),
    flushDelayMs: number('--flush-delay-ms', 0, 0, 5_000),
    sloP95Ms: number('--slo-p95-ms', 100, 1, 60_000, false),
    ...(dockerProject === undefined ? {} : { dockerProject }),
  }
}
