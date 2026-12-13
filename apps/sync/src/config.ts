import { isIP } from 'node:net'

import { z } from 'zod'

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const

/**
 * A comma-separated list of browser origins ("https://app.example.com,https://admin.example.com").
 * Exact origins only: scheme + host [+ port], no path, no trailing slash, no wildcards. A wildcard
 * or a sloppy match is precisely how an Origin allow-list ends up letting an attacker's site in.
 *
 * The URL parser alone is NOT enough: it happily accepts `https://*.example.com` (the `*` is a
 * legal host character to it), so the shape is checked explicitly as well.
 */
const ORIGIN_SHAPE = /^https?:\/\/(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])(?::\d{1,5})?$/

const originList = z.string().transform((raw, ctx) => {
  const origins: string[] = []
  for (const part of raw.split(',').map((entry) => entry.trim()).filter((entry) => entry !== '')) {
    let origin = ''
    try {
      origin = new URL(part).origin
    } catch {
      // falls through to the check below
    }
    if (origin !== part || !ORIGIN_SHAPE.test(part)) {
      ctx.addIssue({
        code: 'custom',
        message:
          'every entry must be an exact origin such as https://app.example.com (scheme and host, optional port; no path, no trailing slash, no wildcard)',
      })
      return z.NEVER
    }
    origins.push(origin)
  }
  if (origins.length === 0) {
    ctx.addIssue({ code: 'custom', message: 'at least one origin is required' })
    return z.NEVER
  }
  return origins
})

const schema = z
  .object({
    SYNC_PORT: z.coerce.number().int().min(1).max(65535).default(1234),
    // The address to listen on, as an IP. Unset = all interfaces (what a container needs).
    // Set it to 127.0.0.1 to accept only local connections.
    SYNC_HOST: z
      .string()
      .refine((value) => isIP(value) !== 0, 'must be an IP address such as 127.0.0.1 or ::1')
      .optional(),
    SYNC_NAME: z.string().min(1).default('sync-local'),
    SYNC_LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
    // Hard cap on graceful shutdown. Keep it below the orchestrator's kill timeout
    // (Kubernetes defaults to 30s).
    SYNC_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(20_000),

    DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, 'must be a postgres:// URL'),
    SYNC_DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),

    // Hocuspocus saves a changed document after this much quiet, but never later than the max.
    SYNC_STORE_DEBOUNCE_MS: z.coerce.number().int().min(0).default(2000),
    SYNC_STORE_MAX_DEBOUNCE_MS: z.coerce.number().int().min(0).default(10_000),
    // The first sync message carries a whole document, so this must exceed the largest one.
    SYNC_MAX_PAYLOAD_BYTES: z.coerce.number().int().min(1024).default(8 * 1024 * 1024),

    // When a save fails the document is kept and retried by itself: first after about BASE, then
    // doubling up to MAX. (See src/unsaved.ts.)
    SYNC_SAVE_RETRY_BASE_MS: z.coerce.number().int().min(10).default(1_000),
    SYNC_SAVE_RETRY_MAX_MS: z.coerce.number().int().min(10).default(30_000),

    // --- Version history (ADR 0012) ---
    // While people edit, the state a save replaces is kept as an automatic version, at most once per
    // this many seconds. 0 turns automatic versions off (named versions still work).
    SYNC_VERSION_AUTO_INTERVAL_SECONDS: z.coerce.number().int().min(0).max(86_400).default(600),
    // Automatic versions kept per document (the oldest are deleted). Named versions are never deleted
    // automatically.
    SYNC_VERSION_AUTO_MAX: z.coerce.number().int().min(1).max(1_000).default(100),
    // Named versions allowed per document, so the history cannot be filled without limit.
    SYNC_VERSION_NAMED_MAX: z.coerce.number().int().min(1).max(1_000).default(200),

    // --- Storage format (ADR 0016) ---
    // Which Yjs encoding new saves are written in: 2 (denser; the default) or 1 (the original). Reading
    // handles both, always. Set 1 DURING a rolling upgrade from a release that only understands format 1,
    // then switch to 2 once every node is upgraded; see docs/runbooks/rolling-upgrade.md.
    SYNC_STATE_FORMAT: z.enum(['1', '2']).default('2').transform((value) => (value === '1' ? (1 as const) : (2 as const))),

    // --- Who may connect (ADR 0008, ADR 0009) ---
    // Where the public keys that verify tickets are published (Django's /.well-known/jwks.json).
    SYNC_TICKET_JWKS_URL: z.string().regex(/^https?:\/\//, 'must be an http(s):// URL'),
    // A ticket is only accepted if it was issued by this issuer FOR this audience.
    SYNC_TICKET_ISSUER: z.string().min(1).default('collab-api'),
    SYNC_TICKET_AUDIENCE: z.string().min(1).default('collab-sync'),
    // Browser origins allowed to open a WebSocket. Required: there is no "allow all" setting.
    SYNC_ALLOWED_ORIGINS: originList,

    // --- Reacting to permission changes ---
    SYNC_REDIS_URL: z.string().regex(/^rediss?:\/\//, 'must be a redis:// or rediss:// URL'),
    // Must match Django's PERMISSION_EVENTS_CHANNEL.
    SYNC_PERMISSION_CHANNEL: z.string().min(1).default('collab:perm-changed'),
    // Must match Django's COMMENT_EVENTS_CHANNEL. Carries "the comments on this document changed".
    SYNC_COMMENT_CHANNEL: z.string().min(1).default('collab:comments-changed'),
    // Backstop if Redis is down: every connection is closed after about this long, which forces a
    // fresh ticket (and so a fresh permission check). Bounds how stale a permission can be.
    SYNC_MAX_CONNECTION_AGE_SECONDS: z.coerce.number().int().min(10).max(86_400).default(900),

    // --- Running more than one node (ADR 0015) ---
    // Relay document changes between nodes through Redis. Normally a document lives on ONE node (the
    // router sends everyone who opens it to the same place), but while a node is down, or being
    // replaced, the same document can briefly be open on two. With this on, those two copies stay in
    // step; with it off they would drift apart until one was reloaded. Turn it off only for a single node.
    SYNC_FANOUT: z.enum(['true', 'false']).default('true').transform((value) => value === 'true'),
    // Prefix for the Redis channels used by fan-out. All nodes of one deployment must share it, and
    // two deployments sharing a Redis must differ.
    SYNC_FANOUT_PREFIX: z.string().min(1).default('collab-sync'),
    // Behind the router, the WebSocket URL path is "/<document id>" and the router picks the node
    // from it. When this is on, a connection whose path is missing or names a different document than
    // the one it asks for is refused, so a client cannot park a document on the wrong node.
    SYNC_REQUIRE_DOCUMENT_PATH: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),

    // --- Abuse limits ---
    // New WebSocket connections allowed per client address per minute.
    SYNC_UPGRADE_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(60),
    // How many reverse proxies sit in front of this service and append to X-Forwarded-For
    // (0 = clients connect directly). Used only to find the client address for the limit above.
    SYNC_TRUSTED_PROXY_COUNT: z.coerce.number().int().min(0).max(10).default(0),
    // Messages per second one connection may send (sustained), and the short burst it may exceed that by.
    SYNC_MESSAGE_RATE_PER_SECOND: z.coerce.number().min(1).default(50),
    SYNC_MESSAGE_BURST: z.coerce.number().int().min(1).default(200),
    // BYTES per second one connection may send (sustained). The burst is one whole maximum-size message, so a
    // legitimate first sync of a big document always fits. Without this, a single editor could send 50 messages
    // a second of up to SYNC_MAX_PAYLOAD_BYTES each and fill a node's memory and the database.
    SYNC_MESSAGE_BYTES_PER_SECOND: z.coerce.number().int().min(1024).default(1024 * 1024),

    // --- Load shedding (ADR 0016): what one node will take on before it says "not here, try again" ---
    // Open WebSockets, counting ones that have not finished authenticating. Over this, a new connection is
    // refused with HTTP 503 and a Retry-After, and the browser tries again.
    SYNC_MAX_CONNECTIONS: z.coerce.number().int().min(1).default(5_000),
    // Documents held in memory at once. A document that is not already open here is refused over this (the
    // browser is told "unavailable" and retries); people joining a document that IS open here are never refused.
    SYNC_MAX_DOCUMENTS: z.coerce.number().int().min(1).default(2_000),
  })
  .superRefine((value, ctx) => {
    if (value.SYNC_STORE_MAX_DEBOUNCE_MS < value.SYNC_STORE_DEBOUNCE_MS) {
      ctx.addIssue({
        code: 'custom',
        path: ['SYNC_STORE_MAX_DEBOUNCE_MS'],
        message: 'must be greater than or equal to SYNC_STORE_DEBOUNCE_MS',
      })
    }
    if (value.SYNC_SAVE_RETRY_MAX_MS < value.SYNC_SAVE_RETRY_BASE_MS) {
      ctx.addIssue({
        code: 'custom',
        path: ['SYNC_SAVE_RETRY_MAX_MS'],
        message: 'must be greater than or equal to SYNC_SAVE_RETRY_BASE_MS',
      })
    }
  })

export interface Config {
  port: number
  /** Address to bind; undefined means all interfaces. */
  host: string | undefined
  name: string
  logLevel: (typeof LOG_LEVELS)[number]
  shutdownTimeoutMs: number
  databaseUrl: string
  dbPoolMax: number
  storeDebounceMs: number
  storeMaxDebounceMs: number
  maxPayloadBytes: number
  saveRetry: { baseMs: number; maxMs: number }
  versions: { autoIntervalMs: number; autoMax: number; namedMax: number }
  stateFormat: 1 | 2
  ticket: { jwksUrl: string; issuer: string; audience: string }
  allowedOrigins: readonly string[]
  redisUrl: string
  permissionChannel: string
  commentChannel: string
  maxConnectionAgeMs: number
  fanout: boolean
  fanoutPrefix: string
  requireDocumentPath: boolean
  upgradeLimitPerMinute: number
  trustedProxyCount: number
  messageRatePerSecond: number
  messageBurst: number
  messageBytesPerSecond: number
  maxConnections: number
  maxDocuments: number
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
 * and DATABASE_URL / SYNC_REDIS_URL can contain a password).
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
    host: data.SYNC_HOST,
    name: data.SYNC_NAME,
    logLevel: data.SYNC_LOG_LEVEL,
    shutdownTimeoutMs: data.SYNC_SHUTDOWN_TIMEOUT_MS,
    databaseUrl: data.DATABASE_URL,
    dbPoolMax: data.SYNC_DB_POOL_MAX,
    storeDebounceMs: data.SYNC_STORE_DEBOUNCE_MS,
    storeMaxDebounceMs: data.SYNC_STORE_MAX_DEBOUNCE_MS,
    maxPayloadBytes: data.SYNC_MAX_PAYLOAD_BYTES,
    saveRetry: { baseMs: data.SYNC_SAVE_RETRY_BASE_MS, maxMs: data.SYNC_SAVE_RETRY_MAX_MS },
    versions: {
      autoIntervalMs: data.SYNC_VERSION_AUTO_INTERVAL_SECONDS * 1000,
      autoMax: data.SYNC_VERSION_AUTO_MAX,
      namedMax: data.SYNC_VERSION_NAMED_MAX,
    },
    stateFormat: data.SYNC_STATE_FORMAT,
    ticket: {
      jwksUrl: data.SYNC_TICKET_JWKS_URL,
      issuer: data.SYNC_TICKET_ISSUER,
      audience: data.SYNC_TICKET_AUDIENCE,
    },
    allowedOrigins: data.SYNC_ALLOWED_ORIGINS,
    redisUrl: data.SYNC_REDIS_URL,
    permissionChannel: data.SYNC_PERMISSION_CHANNEL,
    commentChannel: data.SYNC_COMMENT_CHANNEL,
    maxConnectionAgeMs: data.SYNC_MAX_CONNECTION_AGE_SECONDS * 1000,
    fanout: data.SYNC_FANOUT,
    fanoutPrefix: data.SYNC_FANOUT_PREFIX,
    requireDocumentPath: data.SYNC_REQUIRE_DOCUMENT_PATH,
    upgradeLimitPerMinute: data.SYNC_UPGRADE_RATE_LIMIT_PER_MINUTE,
    trustedProxyCount: data.SYNC_TRUSTED_PROXY_COUNT,
    messageRatePerSecond: data.SYNC_MESSAGE_RATE_PER_SECOND,
    messageBurst: data.SYNC_MESSAGE_BURST,
    messageBytesPerSecond: data.SYNC_MESSAGE_BYTES_PER_SECOND,
    maxConnections: data.SYNC_MAX_CONNECTIONS,
    maxDocuments: data.SYNC_MAX_DOCUMENTS,
  }
}
