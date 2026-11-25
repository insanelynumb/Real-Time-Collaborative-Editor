import { z } from 'zod'

const schema = z.object({
  SYNC_PORT: z.coerce.number().int().min(1).max(65535).default(1234),
  SYNC_NAME: z.string().min(1).default('sync-local'),
  SYNC_LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  // Hard cap on graceful shutdown. Keep it below the orchestrator's kill timeout
  // (Kubernetes defaults to 30s).
  SYNC_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(20_000),
})

export interface Config {
  port: number
  name: string
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent'
  shutdownTimeoutMs: number
}

export class ConfigError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid configuration:\n${issues.map((issue) => `  - ${issue}`).join('\n')}`)
    this.name = 'ConfigError'
  }
}

/**
 * Validate environment variables once at startup so a misconfigured service
 * fails immediately and loudly instead of misbehaving later.
 * Error messages name the variable but never echo its value (it could be a secret).
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // An empty string means "unset". Without this, z.coerce.number() would turn
  // `SYNC_PORT=` into 0 and silently pick a random port.
  const present = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined && value !== ''),
  )

  const result = schema.safeParse(present)
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    )
  }

  const data = result.data
  return {
    port: data.SYNC_PORT,
    name: data.SYNC_NAME,
    logLevel: data.SYNC_LOG_LEVEL,
    shutdownTimeoutMs: data.SYNC_SHUTDOWN_TIMEOUT_MS,
  }
}
