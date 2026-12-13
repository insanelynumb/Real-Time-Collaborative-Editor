import { describe, expect, it } from 'vitest'

import { ConfigError, loadConfig } from '../src/config.js'

const DB = 'postgres://collab:secret@localhost:5433/collab'
const REQUIRED = {
  DATABASE_URL: DB,
  SYNC_TICKET_JWKS_URL: 'http://api:8000/.well-known/jwks.json',
  SYNC_ALLOWED_ORIGINS: 'http://localhost:5173',
  SYNC_REDIS_URL: 'redis://localhost:6380',
}

function errorMessage(env: NodeJS.ProcessEnv): string {
  try {
    loadConfig(env)
  } catch (error) {
    return (error as Error).message
  }
  throw new Error('expected loadConfig to throw')
}

describe('loadConfig', () => {
  it('applies safe defaults', () => {
    expect(loadConfig(REQUIRED)).toEqual({
      port: 1234,
      name: 'sync-local',
      logLevel: 'info',
      shutdownTimeoutMs: 20_000,
      databaseUrl: DB,
      dbPoolMax: 10,
      storeDebounceMs: 2000,
      storeMaxDebounceMs: 10_000,
      maxPayloadBytes: 8 * 1024 * 1024,
      saveRetry: { baseMs: 1_000, maxMs: 30_000 },
      versions: { autoIntervalMs: 600_000, autoMax: 100, namedMax: 200 },
      ticket: {
        jwksUrl: 'http://api:8000/.well-known/jwks.json',
        issuer: 'collab-api',
        audience: 'collab-sync',
      },
      allowedOrigins: ['http://localhost:5173'],
      redisUrl: 'redis://localhost:6380',
      permissionChannel: 'collab:perm-changed',
      commentChannel: 'collab:comments-changed',
      maxConnectionAgeMs: 900_000,
      fanout: true,
      fanoutPrefix: 'collab-sync',
      requireDocumentPath: false,
      stateFormat: 2,
      upgradeLimitPerMinute: 60,
      trustedProxyCount: 0,
      messageRatePerSecond: 50,
      messageBurst: 200,
      messageBytesPerSecond: 1024 * 1024,
      maxConnections: 5_000,
      maxDocuments: 2_000,
    })
  })

  it('reads and coerces values from the environment', () => {
    const config = loadConfig({
      ...REQUIRED,
      SYNC_PORT: '4321',
      SYNC_NAME: 'sync-eu-1',
      SYNC_LOG_LEVEL: 'debug',
      SYNC_SHUTDOWN_TIMEOUT_MS: '5000',
      SYNC_DB_POOL_MAX: '3',
      SYNC_STORE_DEBOUNCE_MS: '100',
      SYNC_STORE_MAX_DEBOUNCE_MS: '500',
      SYNC_MAX_PAYLOAD_BYTES: '2048',
      SYNC_TICKET_ISSUER: 'issuer-x',
      SYNC_TICKET_AUDIENCE: 'audience-x',
      SYNC_PERMISSION_CHANNEL: 'chan',
      SYNC_COMMENT_CHANNEL: 'comments-chan',
      SYNC_MAX_CONNECTION_AGE_SECONDS: '60',
      SYNC_UPGRADE_RATE_LIMIT_PER_MINUTE: '5',
      SYNC_TRUSTED_PROXY_COUNT: '2',
      SYNC_MESSAGE_RATE_PER_SECOND: '10',
      SYNC_MESSAGE_BURST: '20',
    })

    expect(config).toMatchObject({
      port: 4321,
      name: 'sync-eu-1',
      logLevel: 'debug',
      shutdownTimeoutMs: 5000,
      dbPoolMax: 3,
      storeDebounceMs: 100,
      storeMaxDebounceMs: 500,
      maxPayloadBytes: 2048,
      ticket: { issuer: 'issuer-x', audience: 'audience-x' },
      permissionChannel: 'chan',
      commentChannel: 'comments-chan',
      maxConnectionAgeMs: 60_000,
      upgradeLimitPerMinute: 5,
      trustedProxyCount: 2,
      messageRatePerSecond: 10,
      messageBurst: 20,
    })
  })

  it('treats empty strings as unset instead of coercing them to 0', () => {
    expect(loadConfig({ ...REQUIRED, SYNC_PORT: '' }).port).toBe(1234)
  })

  it('reads the load-shedding limits, and refuses nonsense for them', () => {
    expect(
      loadConfig({ ...REQUIRED, SYNC_MAX_CONNECTIONS: '10', SYNC_MAX_DOCUMENTS: '3', SYNC_MESSAGE_BYTES_PER_SECOND: '2048' }),
    ).toMatchObject({ maxConnections: 10, maxDocuments: 3, messageBytesPerSecond: 2048 })
    expect(errorMessage({ ...REQUIRED, SYNC_MAX_CONNECTIONS: '0' })).toContain('SYNC_MAX_CONNECTIONS')
    expect(errorMessage({ ...REQUIRED, SYNC_MAX_DOCUMENTS: '-5' })).toContain('SYNC_MAX_DOCUMENTS')
    expect(errorMessage({ ...REQUIRED, SYNC_MESSAGE_BYTES_PER_SECOND: '10' })).toContain('SYNC_MESSAGE_BYTES_PER_SECOND')
  })

  it('reads the multi-node settings, and accepts only true or false for the switches', () => {
    expect(
      loadConfig({ ...REQUIRED, SYNC_FANOUT: 'false', SYNC_FANOUT_PREFIX: 'prod-eu', SYNC_REQUIRE_DOCUMENT_PATH: 'true' }),
    ).toMatchObject({ fanout: false, fanoutPrefix: 'prod-eu', requireDocumentPath: true })
    expect(errorMessage({ ...REQUIRED, SYNC_FANOUT: 'yes' })).toContain('SYNC_FANOUT')
    expect(errorMessage({ ...REQUIRED, SYNC_REQUIRE_DOCUMENT_PATH: '1' })).toContain('SYNC_REQUIRE_DOCUMENT_PATH')
  })

  it('listens on all interfaces unless told otherwise, and accepts only an IP address as the host', () => {
    expect(loadConfig(REQUIRED).host).toBeUndefined()
    expect(loadConfig({ ...REQUIRED, SYNC_HOST: '127.0.0.1' }).host).toBe('127.0.0.1')
    expect(loadConfig({ ...REQUIRED, SYNC_HOST: '::1' }).host).toBe('::1')
    expect(errorMessage({ ...REQUIRED, SYNC_HOST: 'not an ip' })).toContain('SYNC_HOST')
  })

  it('requires DATABASE_URL and insists it is a postgres:// URL', () => {
    expect(errorMessage({ ...REQUIRED, DATABASE_URL: undefined })).toContain('DATABASE_URL')
    expect(errorMessage({ ...REQUIRED, DATABASE_URL: 'mysql://localhost/db' })).toContain('DATABASE_URL')
  })

  it('rejects invalid values and names every offending variable', () => {
    const message = errorMessage({ ...REQUIRED, SYNC_PORT: 'abc', SYNC_LOG_LEVEL: 'loud' })

    expect(message).toContain('SYNC_PORT')
    expect(message).toContain('SYNC_LOG_LEVEL')
  })

  it('never echoes rejected values back, since they can be secrets', () => {
    const message = errorMessage({
      ...REQUIRED,
      DATABASE_URL: 'mysql://user:hunter2@host/db',
      SYNC_REDIS_URL: 'http://user:hunter4@host',
      SYNC_LOG_LEVEL: 'hunter3-not-a-level',
    })

    expect(message).not.toContain('hunter2')
    expect(message).not.toContain('hunter3')
    expect(message).not.toContain('hunter4')
  })

  it('rejects out-of-range ports', () => {
    expect(() => loadConfig({ ...REQUIRED, SYNC_PORT: '70000' })).toThrow(ConfigError)
    expect(() => loadConfig({ ...REQUIRED, SYNC_PORT: '0' })).toThrow(ConfigError)
  })

  it('rejects a max debounce shorter than the debounce', () => {
    const message = errorMessage({
      ...REQUIRED,
      SYNC_STORE_DEBOUNCE_MS: '5000',
      SYNC_STORE_MAX_DEBOUNCE_MS: '1000',
    })

    expect(message).toContain('SYNC_STORE_MAX_DEBOUNCE_MS')
  })

  it('reads the save-retry timing and rejects a maximum shorter than the base', () => {
    expect(loadConfig({ ...REQUIRED, SYNC_SAVE_RETRY_BASE_MS: '50', SYNC_SAVE_RETRY_MAX_MS: '200' }).saveRetry).toEqual({
      baseMs: 50,
      maxMs: 200,
    })
    expect(errorMessage({ ...REQUIRED, SYNC_SAVE_RETRY_BASE_MS: '5000', SYNC_SAVE_RETRY_MAX_MS: '100' })).toContain(
      'SYNC_SAVE_RETRY_MAX_MS',
    )
  })

  it('reads the version-history limits, converting the interval to milliseconds', () => {
    expect(
      loadConfig({
        ...REQUIRED,
        SYNC_VERSION_AUTO_INTERVAL_SECONDS: '30',
        SYNC_VERSION_AUTO_MAX: '7',
        SYNC_VERSION_NAMED_MAX: '9',
      }).versions,
    ).toEqual({ autoIntervalMs: 30_000, autoMax: 7, namedMax: 9 })
  })

  it('lets an operator turn automatic versions off with an interval of 0', () => {
    expect(loadConfig({ ...REQUIRED, SYNC_VERSION_AUTO_INTERVAL_SECONDS: '0' }).versions.autoIntervalMs).toBe(0)
  })

  it.each([
    ['SYNC_VERSION_AUTO_INTERVAL_SECONDS', '-1'],
    ['SYNC_VERSION_AUTO_INTERVAL_SECONDS', '86401'],
    ['SYNC_VERSION_AUTO_MAX', '0'],
    ['SYNC_VERSION_AUTO_MAX', '1001'],
    ['SYNC_VERSION_NAMED_MAX', '0'],
    ['SYNC_VERSION_NAMED_MAX', 'lots'],
  ])('rejects %s=%s, naming the variable', (name, value) => {
    expect(errorMessage({ ...REQUIRED, [name]: value })).toContain(name)
  })
})

describe('who may connect', () => {
  it.each(['SYNC_TICKET_JWKS_URL', 'SYNC_ALLOWED_ORIGINS', 'SYNC_REDIS_URL'])(
    'refuses to start without %s: there is no open or "deny nothing" default',
    (name) => {
      expect(errorMessage({ ...REQUIRED, [name]: undefined })).toContain(name)
    },
  )

  it('has no development bypass: the old auth-mode settings do nothing', () => {
    const config = loadConfig({ ...REQUIRED, SYNC_AUTH_MODE: 'dev-open', SYNC_ENV: 'development' })

    expect(config).not.toHaveProperty('authMode')
    expect(config).not.toHaveProperty('env')
  })

  it('accepts several origins, trimming spaces', () => {
    const config = loadConfig({
      ...REQUIRED,
      SYNC_ALLOWED_ORIGINS: 'https://app.example.com, http://localhost:5173 ,https://admin.example.com:8443',
    })

    expect(config.allowedOrigins).toEqual([
      'https://app.example.com',
      'http://localhost:5173',
      'https://admin.example.com:8443',
    ])
  })

  it.each([
    ['a wildcard', '*'],
    ['a wildcard subdomain', 'https://*.example.com'],
    ['a trailing slash', 'https://app.example.com/'],
    ['a path', 'https://app.example.com/app'],
    ['no scheme', 'app.example.com'],
    ['the literal null origin', 'null'],
    ['an upper-case host (browsers send lower-case)', 'https://App.Example.com'],
    ['one bad entry among good ones', 'https://app.example.com,*'],
    ['only commas', ',,'],
  ])('rejects an origin list with %s', (_label, value) => {
    expect(errorMessage({ ...REQUIRED, SYNC_ALLOWED_ORIGINS: value })).toContain('SYNC_ALLOWED_ORIGINS')
  })

  it('requires an http(s) key-set URL and a redis URL', () => {
    expect(errorMessage({ ...REQUIRED, SYNC_TICKET_JWKS_URL: 'file:///etc/passwd' })).toContain(
      'SYNC_TICKET_JWKS_URL',
    )
    expect(errorMessage({ ...REQUIRED, SYNC_REDIS_URL: 'localhost:6380' })).toContain('SYNC_REDIS_URL')
  })

  it('bounds the connection age and the trusted proxy count', () => {
    expect(() => loadConfig({ ...REQUIRED, SYNC_MAX_CONNECTION_AGE_SECONDS: '1' })).toThrow(ConfigError)
    expect(() => loadConfig({ ...REQUIRED, SYNC_TRUSTED_PROXY_COUNT: '-1' })).toThrow(ConfigError)
    expect(() => loadConfig({ ...REQUIRED, SYNC_TRUSTED_PROXY_COUNT: '99' })).toThrow(ConfigError)
  })
})
