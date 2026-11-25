import { describe, expect, it } from 'vitest'

import { ConfigError, loadConfig } from '../src/config.js'

describe('loadConfig', () => {
  it('applies safe defaults when nothing is set', () => {
    expect(loadConfig({})).toEqual({
      port: 1234,
      name: 'sync-local',
      logLevel: 'info',
      shutdownTimeoutMs: 20_000,
    })
  })

  it('reads and coerces values from the environment', () => {
    const config = loadConfig({
      SYNC_PORT: '4321',
      SYNC_NAME: 'sync-eu-1',
      SYNC_LOG_LEVEL: 'debug',
      SYNC_SHUTDOWN_TIMEOUT_MS: '5000',
    })

    expect(config).toEqual({ port: 4321, name: 'sync-eu-1', logLevel: 'debug', shutdownTimeoutMs: 5000 })
  })

  it('treats empty strings as unset instead of coercing them to 0', () => {
    expect(loadConfig({ SYNC_PORT: '' }).port).toBe(1234)
  })

  it('rejects invalid values and names every offending variable', () => {
    expect.assertions(3)
    try {
      loadConfig({ SYNC_PORT: 'abc', SYNC_LOG_LEVEL: 'loud' })
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError)
      expect((error as ConfigError).message).toContain('SYNC_PORT')
      expect((error as ConfigError).message).toContain('SYNC_LOG_LEVEL')
    }
  })

  it('does not echo rejected values back, since they could be secrets', () => {
    expect.assertions(1)
    try {
      loadConfig({ SYNC_LOG_LEVEL: 'hunter2-not-a-level' })
    } catch (error) {
      expect((error as ConfigError).message).not.toContain('hunter2')
    }
  })

  it('rejects out-of-range ports', () => {
    expect(() => loadConfig({ SYNC_PORT: '70000' })).toThrow(ConfigError)
    expect(() => loadConfig({ SYNC_PORT: '0' })).toThrow(ConfigError)
  })
})
