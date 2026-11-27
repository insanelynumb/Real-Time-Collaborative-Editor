import { describe, expect, it } from 'vitest'

import { ConfigError, loadConfig } from '../src/config.js'

const DB = 'postgres://collab:secret@localhost:5433/collab'

function errorMessage(env: NodeJS.ProcessEnv): string {
  try {
    loadConfig(env)
  } catch (error) {
    return (error as Error).message
  }
  throw new Error('expected loadConfig to throw')
}

describe('loadConfig', () => {
  it('applies safe defaults: production environment, deny-all auth', () => {
    expect(loadConfig({ DATABASE_URL: DB })).toEqual({
      port: 1234,
      name: 'sync-local',
      logLevel: 'info',
      shutdownTimeoutMs: 20_000,
      env: 'production',
      authMode: 'deny',
      databaseUrl: DB,
      dbPoolMax: 10,
      storeDebounceMs: 2000,
      storeMaxDebounceMs: 10_000,
      maxPayloadBytes: 8 * 1024 * 1024,
    })
  })

  it('reads and coerces values from the environment', () => {
    const config = loadConfig({
      DATABASE_URL: DB,
      SYNC_PORT: '4321',
      SYNC_NAME: 'sync-eu-1',
      SYNC_LOG_LEVEL: 'debug',
      SYNC_SHUTDOWN_TIMEOUT_MS: '5000',
      SYNC_ENV: 'development',
      SYNC_AUTH_MODE: 'dev-open',
      SYNC_DB_POOL_MAX: '3',
      SYNC_STORE_DEBOUNCE_MS: '100',
      SYNC_STORE_MAX_DEBOUNCE_MS: '500',
      SYNC_MAX_PAYLOAD_BYTES: '2048',
    })

    expect(config).toMatchObject({
      port: 4321,
      name: 'sync-eu-1',
      logLevel: 'debug',
      shutdownTimeoutMs: 5000,
      env: 'development',
      authMode: 'dev-open',
      dbPoolMax: 3,
      storeDebounceMs: 100,
      storeMaxDebounceMs: 500,
      maxPayloadBytes: 2048,
    })
  })

  it('treats empty strings as unset instead of coercing them to 0', () => {
    expect(loadConfig({ DATABASE_URL: DB, SYNC_PORT: '' }).port).toBe(1234)
  })

  it('requires DATABASE_URL and insists it is a postgres:// URL', () => {
    expect(errorMessage({})).toContain('DATABASE_URL')
    expect(errorMessage({ DATABASE_URL: 'mysql://localhost/db' })).toContain('DATABASE_URL')
  })

  it('rejects invalid values and names every offending variable', () => {
    const message = errorMessage({ DATABASE_URL: DB, SYNC_PORT: 'abc', SYNC_LOG_LEVEL: 'loud' })

    expect(message).toContain('SYNC_PORT')
    expect(message).toContain('SYNC_LOG_LEVEL')
  })

  it('never echoes rejected values back, since they can be secrets', () => {
    const message = errorMessage({
      DATABASE_URL: 'mysql://user:hunter2@host/db',
      SYNC_LOG_LEVEL: 'hunter3-not-a-level',
    })

    expect(message).not.toContain('hunter2')
    expect(message).not.toContain('hunter3')
  })

  it('rejects out-of-range ports', () => {
    expect(() => loadConfig({ DATABASE_URL: DB, SYNC_PORT: '70000' })).toThrow(ConfigError)
    expect(() => loadConfig({ DATABASE_URL: DB, SYNC_PORT: '0' })).toThrow(ConfigError)
  })

  describe('dev-open auth mode', () => {
    it.each(['development', 'test'])('is allowed when SYNC_ENV=%s', (env) => {
      const config = loadConfig({ DATABASE_URL: DB, SYNC_ENV: env, SYNC_AUTH_MODE: 'dev-open' })

      expect(config.authMode).toBe('dev-open')
    })

    it('is REFUSED when SYNC_ENV=production', () => {
      const message = errorMessage({
        DATABASE_URL: DB,
        SYNC_ENV: 'production',
        SYNC_AUTH_MODE: 'dev-open',
      })

      expect(message).toContain('SYNC_AUTH_MODE')
    })

    it('is REFUSED when SYNC_ENV is forgotten, because the default is production', () => {
      expect(() => loadConfig({ DATABASE_URL: DB, SYNC_AUTH_MODE: 'dev-open' })).toThrow(ConfigError)
    })
  })

  it('rejects a max debounce shorter than the debounce', () => {
    const message = errorMessage({
      DATABASE_URL: DB,
      SYNC_STORE_DEBOUNCE_MS: '5000',
      SYNC_STORE_MAX_DEBOUNCE_MS: '1000',
    })

    expect(message).toContain('SYNC_STORE_MAX_DEBOUNCE_MS')
  })
})
