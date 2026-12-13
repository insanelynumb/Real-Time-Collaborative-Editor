import type { IncomingMessage } from 'node:http'

import { describe, expect, it } from 'vitest'

import { clientAddress, isAllowedOrigin } from '../src/auth/request.js'
import { RateLimiter, TokenBucket } from '../src/limits.js'

describe('RateLimiter', () => {
  it('allows up to the limit within a window, then refuses', () => {
    const limiter = new RateLimiter(3, 60_000, () => 0)

    expect([1, 2, 3, 4, 5].map(() => limiter.hit('a').allowed)).toEqual([true, true, true, false, false])
  })

  it('keeps keys independent', () => {
    const limiter = new RateLimiter(1, 60_000, () => 0)

    expect(limiter.hit('a').allowed).toBe(true)
    expect(limiter.hit('b').allowed).toBe(true)
    expect(limiter.hit('a').allowed).toBe(false)
  })

  it('gives the allowance back when the window ends', () => {
    let now = 0
    const limiter = new RateLimiter(1, 60_000, () => now)
    limiter.hit('a')
    expect(limiter.hit('a').allowed).toBe(false)

    now = 60_000

    expect(limiter.hit('a').allowed).toBe(true)
  })

  it('tells a refused caller how long to wait, rounded up', () => {
    let now = 1_000
    const limiter = new RateLimiter(1, 60_000, () => now)
    limiter.hit('a')
    now = 1_000 + 14_500

    expect(limiter.hit('a').retryAfterSeconds).toBe(46) // 45.5 s left
  })

  it('forgets finished windows when swept', () => {
    let now = 0
    const limiter = new RateLimiter(1, 1_000, () => now)
    limiter.hit('a')
    limiter.hit('b')
    now = 5_000

    limiter.sweep()

    expect(limiter.size).toBe(0)
  })

  it('cannot be made to grow without bound by an attacker inventing keys', () => {
    const limiter = new RateLimiter(1, 60_000, () => 0, 100)

    for (let i = 0; i < 10_000; i++) limiter.hit(`fake-${i}`)

    expect(limiter.size).toBeLessThanOrEqual(100)
  })
})

describe('TokenBucket', () => {
  it('counts bytes when a message takes its size as the cost, and takes nothing when it cannot pay', () => {
    let now = 0
    const bucket = new TokenBucket(1000, 100, () => now) // a 1000-byte burst, refilling 100 bytes a second

    expect(bucket.take(600)).toBe(true)
    expect(bucket.take(600)).toBe(false) // 400 left: refused, and it must not have taken the 400
    expect(bucket.take(400)).toBe(true)
    expect(bucket.take(1)).toBe(false)

    now = 3_000 // 3 seconds: 300 bytes back
    expect(bucket.take(301)).toBe(false)
    expect(bucket.take(300)).toBe(true)
  })

  it('lets one whole maximum-size message through when the bucket is full, whatever the sustained rate', () => {
    const bucket = new TokenBucket(8 * 1024 * 1024, 1024, () => 0)

    expect(bucket.take(8 * 1024 * 1024)).toBe(true)
    expect(bucket.take(1)).toBe(false)
  })

  it('allows a burst up to its capacity, then refuses', () => {
    const bucket = new TokenBucket(3, 1, () => 0)

    expect([1, 2, 3, 4].map(() => bucket.take())).toEqual([true, true, true, false])
  })

  it('refills at the configured rate, never beyond capacity', () => {
    let now = 0
    const bucket = new TokenBucket(3, 2, () => now) // 2 tokens per second
    for (let i = 0; i < 3; i++) bucket.take()
    expect(bucket.take()).toBe(false)

    now = 1_000 // +2 tokens

    expect([bucket.take(), bucket.take(), bucket.take()]).toEqual([true, true, false])

    now = 1_000_000 // a long pause refills to capacity only, not to "a million tokens"
    expect([1, 2, 3, 4].map(() => bucket.take())).toEqual([true, true, true, false])
  })

  it('lets a steady, human-paced stream through forever', () => {
    let now = 0
    const bucket = new TokenBucket(5, 10, () => now) // 10 messages/s sustained
    for (let i = 0; i < 1_000; i++) {
      now += 200 // one message every 200 ms = 5/s
      expect(bucket.take()).toBe(true)
    }
  })
})

describe('isAllowedOrigin', () => {
  const allowed = new Set(['https://app.example.com', 'http://localhost:5173'])

  it('accepts an exact match', () => {
    expect(isAllowedOrigin('https://app.example.com', allowed)).toBe(true)
  })

  it.each([
    ['a missing header', undefined],
    ['an empty header', ''],
    ['the same header sent twice', ['https://app.example.com', 'https://app.example.com']],
    ['a different case', 'HTTPS://APP.EXAMPLE.COM'],
    ['a trailing slash', 'https://app.example.com/'],
    ['a subdomain', 'https://evil.app.example.com'],
    ['a prefix match', 'https://app.example.com.evil.net'],
  ])('refuses %s', (_label, value) => {
    expect(isAllowedOrigin(value, allowed)).toBe(false)
  })
})

describe('clientAddress', () => {
  function request(remote: string | undefined, forwarded?: string | string[]): IncomingMessage {
    return {
      socket: { remoteAddress: remote },
      headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded },
    } as unknown as IncomingMessage
  }

  it('uses the socket address when no proxy is trusted, whatever the header says', () => {
    expect(clientAddress(request('10.0.0.9', '1.2.3.4'), 0)).toBe('10.0.0.9')
  })

  it('reads the right-most entry for one trusted proxy', () => {
    expect(clientAddress(request('10.0.0.9', '203.0.113.7'), 1)).toBe('203.0.113.7')
  })

  it('ignores entries the client could have forged on the left', () => {
    expect(clientAddress(request('10.0.0.9', '6.6.6.6, 203.0.113.7'), 1)).toBe('203.0.113.7')
  })

  it('skips the nearest proxies when several are trusted', () => {
    expect(clientAddress(request('10.0.0.9', '203.0.113.7, 10.1.1.1'), 2)).toBe('203.0.113.7')
  })

  it('falls back to the socket when there are fewer entries than trusted proxies', () => {
    expect(clientAddress(request('10.0.0.9', '203.0.113.7'), 2)).toBe('10.0.0.9')
  })

  it.each(['not-an-ip', '', '999.1.1.1', '<script>', '1.2.3.4:80'])('falls back to the socket for %j', (garbage) => {
    expect(clientAddress(request('10.0.0.9', garbage), 1)).toBe('10.0.0.9')
  })

  it('joins a header that was sent more than once', () => {
    expect(clientAddress(request('10.0.0.9', ['6.6.6.6', '203.0.113.7']), 1)).toBe('203.0.113.7')
  })

  it('does not crash when the socket has no address', () => {
    expect(clientAddress(request(undefined), 0)).toBe('unknown')
  })
})
