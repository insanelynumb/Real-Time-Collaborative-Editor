/** Looking at the containers of a throwaway compose project: who is running, how busy, what each sync node holds. */
import { execFile } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface Container {
  name: string
  service: string
}

export async function containersOf(project: string): Promise<Container[]> {
  const { stdout } = await execFileAsync('docker', [
    'ps',
    '--all',
    '--filter',
    `label=com.docker.compose.project=${project}`,
    '--format',
    '{{.Names}}\t{{.Label "com.docker.compose.service"}}',
  ])
  return stdout
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const [name = '', service = ''] = line.split('\t')
      return { name, service }
    })
}

/** The sync nodes among a project's containers (`sync`, `sync-2`, ...; not the router). */
export const syncNodes = (containers: Container[]): Container[] => containers.filter((c) => /^sync(-\d+)?$/.test(c.service))

function toMiB(text: string): number {
  const match = /^([\d.]+)\s*(B|KiB|MiB|GiB)/.exec(text.trim())
  if (match === null) return 0
  const factor = { B: 1 / 1024 / 1024, KiB: 1 / 1024, MiB: 1, GiB: 1024 }[match[2] as 'B' | 'KiB' | 'MiB' | 'GiB']
  return Number(match[1]) * factor
}

export interface Usage {
  cpu: number[]
  memMiB: number[]
}

/** Keeps sampling `docker stats` until `stop.value` is true. A sample that fails is just a missing sample. */
export async function sampleDocker(names: string[], into: Map<string, Usage>, stop: { value: boolean }, shouldRecord: () => boolean): Promise<void> {
  while (!stop.value) {
    try {
      const { stdout } = await execFileAsync('docker', ['stats', '--no-stream', '--format', '{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}', ...names])
      for (const line of stdout.split('\n').filter((l) => l !== '')) {
        const [name = '', cpu = '0%', memory = ''] = line.split('\t')
        if (!shouldRecord()) continue
        const usage = into.get(name) ?? { cpu: [], memMiB: [] }
        usage.cpu.push(Number.parseFloat(cpu))
        usage.memMiB.push(toMiB(memory.split('/')[0] ?? ''))
        into.set(name, usage)
      }
    } catch {
      // see above
    }
    await sleep(500)
  }
}

export interface NodeStatus {
  node: string
  draining: boolean
  documents: number
  connections: number
  fanout: string
  loaded?: boolean
}

/** Ask a node about itself (`/statusz`) from inside its own container, where the port is reachable. */
export async function nodeStatus(container: string, documentId?: string): Promise<NodeStatus | undefined> {
  const url = `http://127.0.0.1:1234/statusz${documentId === undefined ? '' : `?doc=${documentId}`}`
  const script = `fetch(${JSON.stringify(url)}).then((r) => r.text()).then((t) => process.stdout.write(t))`
  try {
    const { stdout } = await execFileAsync('docker', ['exec', container, 'node', '-e', script], { timeout: 20_000 })
    return JSON.parse(stdout) as NodeStatus
  } catch {
    return undefined
  }
}

/** `docker <args>` for the chaos steps (kill, stop, start...). Throws with docker's own message if it fails. */
export async function docker(...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('docker', args, { timeout: 120_000 })
  return stdout.trim()
}
