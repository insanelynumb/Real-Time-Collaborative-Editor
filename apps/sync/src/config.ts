import { z } from 'zod'

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const

const schema = z
  .object({
    SYNC_PORT: z.coerce.number().int().min(1).max(65535).default(1234),
    SYNC_NAME: z.string().min(1).default('sync-local'),
    SYNC_LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
    // Hard cap on graceful shutdown. Keep it below the orchestrator's kill timeout
    // (Kubernetes defaults to 30s).
    SYNC_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(20_000),

    // Defaults to the SAFE value: anything that forgets to set this is treated as production.
    SYNC_ENV: z.enum(['development', 'test', 'production']).default('production'),
    // `deny` refuses every connection (until real ticket auth exists in Phase 2).
    // `dev-open` accepts anyone and exists only for local development.
    SYNC_AUTH_MODE: z.enum(['deny', 'dev-open']).default('deny'),

    DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, 'must be a postgres:// URL'),
    SYNC_DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),

    // Hocuspocus saves a changed document after this much quiet, but never later than the max.
    SYNC_STORE_DEBOUNCE_MS: z.coerce.number().int().min(0).default(2000),
    SYNC_STORE_MAX_DEBOUNCE_MS: z.coerce.number().int().min(0).default(10_000),
    // The first sync message carries a whole document, so this must exceed the largest one.
    SYNC_MAX_PAYLOAD_BYTES: z.coerce.number().int().min(1024).default(8 * 1024 * 1024),
  })
  .superRefine((value, ctx) => {
    if (value.SYNC_AUTH_MODE === 'dev-open' && value.SYNC_ENV === 'production') {
      ctx.addIssue({
        code: 'custom',
        path: ['SYNC_AUTH_MODE'],
        message: 'dev-open accepts anyone and is refused when SYNC_ENV=production',
      })
    }
    if (value.SYNC_STORE_MAX_DEBOUNCE_MS < value.SYNC_STORE_DEBOUNCE_MS) {
      ctx.addIssue({
        code: 'custom',
        path: ['SYNC_STORE_MAX_DEBOUNCE_MS'],
        message: 'must be greater than or equal to SYNC_STORE_DEBOUNCE_MS',
      })
    }
  })

export interface Config {
  port: number
  name: string
  logLevel: (typeof LOG_LEVELS)[number]
  shutdownTimeoutMs: number
  env: 'development' | 'test' | 'production'
  authMode: 'deny' | 'dev-open'
  databaseUrl: string
  dbPoolMax: number
  storeDebounceMs: number
  storeMaxDebounceMs: number
  maxPayloadBytes: number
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
 * Error messages name the variable but never echo its value (it could be a secret,
 * and DATABASE_URL contains a password).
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
    env: data.SYNC_ENV,
    authMode: data.SYNC_AUTH_MODE,
    databaseUrl: data.DATABASE_URL,
    dbPoolMax: data.SYNC_DB_POOL_MAX,
    storeDebounceMs: data.SYNC_STORE_DEBOUNCE_MS,
    storeMaxDebounceMs: data.SYNC_STORE_MAX_DEBOUNCE_MS,
    maxPayloadBytes: data.SYNC_MAX_PAYLOAD_BYTES,
  }
}
