import { createHash, randomBytes, randomUUID } from 'node:crypto'

import { createLocalJWKSet } from 'jose'
import { describe, expect, it } from 'vitest'

import { verifyTicket } from '../src/auth/ticket.js'
import { parseChaosOptions } from '../scripts/load/chaos-options.js'
import { parseLoadOptions, UsageError } from '../scripts/load/options.js'
import { describeSummary, percentile, summarize } from '../scripts/load/stats.js'
import { createTicketMinter } from '../scripts/load/tickets.js'

/** The load tool's own parts. The numbers it reports are only worth reading if these are right. */

describe('percentile (nearest rank)', () => {
  const hundred = Array.from({ length: 100 }, (_, i) => i + 1)

  it('returns a value that was really measured: the smallest one that p% of the samples are at or below', () => {
    expect(percentile(hundred, 50)).toBe(50)
    expect(percentile(hundred, 95)).toBe(95)
    expect(percentile(hundred, 99)).toBe(99)
    expect(percentile(hundred, 100)).toBe(100)
  })

  it('rounds the rank UP, so a high percentile of few samples is the worst one, not an optimistic one', () => {
    expect(percentile([10, 20, 30], 95)).toBe(30)
    expect(percentile([10, 20, 30, 40], 50)).toBe(20)
    expect(percentile([7], 99)).toBe(7)
  })

  it('refuses nonsense instead of returning a number that looks fine', () => {
    expect(() => percentile([], 50)).toThrow(RangeError)
    expect(() => percentile([1], 0)).toThrow(RangeError)
    expect(() => percentile([1], 101)).toThrow(RangeError)
    expect(() => percentile([1], Number.NaN)).toThrow(RangeError)
  })
})

describe('summarize', () => {
  it('sorts numerically (not as text), without touching the input', () => {
    const samples = [100, 9, 25, 3]
    const summary = summarize(samples)
    expect(samples).toEqual([100, 9, 25, 3])
    expect(summary).toMatchObject({ count: 4, min: 3, max: 100, p50: 9 })
    expect(summary?.mean).toBeCloseTo(34.25)
  })

  it('says "no samples" for none, rather than inventing zeroes', () => {
    expect(summarize([])).toBeNull()
    expect(describeSummary(null)).toBe('no samples')
    expect(describeSummary(summarize([1, 2, 3, 4]))).toContain('p95 4.0ms')
  })
})

describe('load options', () => {
  const base = ['--sync', 'ws://localhost:21234', '--origin', 'http://localhost:25173', '--confirm-disposable']

  it('has sensible defaults for many small documents', () => {
    expect(parseLoadOptions(base)).toEqual({
      sync: 'ws://localhost:21234',
      origin: 'http://localhost:25173',
      scenario: 'spread',
      documents: 60,
      clientsPerDocument: 4,
      writersPerDocument: 1,
      durationSeconds: 30,
      warmupSeconds: 5,
      typingHz: 4,
      connectsPerSecond: 40,
      flushDelayMs: 0,
      sloP95Ms: 100,
    })
  })

  it('has different defaults for one hot document, and takes the stack name when given', () => {
    expect(parseLoadOptions([...base, '--scenario', 'hot', '--docker-project', 'collab-p4'])).toMatchObject({
      scenario: 'hot',
      documents: 1,
      clientsPerDocument: 50,
      writersPerDocument: 5,
      dockerProject: 'collab-p4',
    })
  })

  it('will not run without being told the stack is disposable', () => {
    expect(() => parseLoadOptions(['--sync', 'ws://localhost:1234', '--origin', 'http://localhost:5173'])).toThrow(/--confirm-disposable/)
  })

  it.each([
    [['--sync', 'http://localhost:1234'], /--sync must start with ws: or wss:/],
    [['--origin', 'localhost:5173'], /--origin must start with http: or https:/],
    [['--documents', '0'], /--documents must be a whole number from 1/],
    [['--documents', 'many'], /--documents must be a whole number/],
    [['--clients', '1'], /--clients must be a whole number from 2/],
    [['--clients', '3', '--writers', '4'], /--writers cannot be more than --clients/],
    [['--documents', '5000', '--clients', '5'], /more than 20000 connections/],
    [['--typing-hz', '0'], /--typing-hz must be a number from 0.1/],
    [['--scenario', 'chaos'], /--scenario must be spread or hot/],
    [['--scenario', 'hot', '--documents', '3'], /hot scenario is ONE document/],
    [['--duration'], /--duration needs a value/],
    [['--duration', '--warmup'], /--duration needs a value/],
    [['--bogus', '1'], /unknown option --bogus/],
  ])('rejects %j', (extra, message) => {
    expect(() => parseLoadOptions([...base, ...extra])).toThrow(UsageError)
    expect(() => parseLoadOptions([...base, ...extra])).toThrow(message)
  })

  it('lets a later flag override a default but never accepts a missing address', () => {
    expect(parseLoadOptions([...base, '--clients', '10', '--writers', '3']).clientsPerDocument).toBe(10)
    expect(() => parseLoadOptions(['--confirm-disposable'])).toThrow(/--sync is required/)
  })
})

describe('chaos options', () => {
  const base = ['--sync', 'ws://localhost:21234', '--origin', 'http://localhost:25173', '--project', 'collab-p4', '--confirm-disposable']

  it('defaults to every scenario on a modest fleet', () => {
    expect(parseChaosOptions(base)).toEqual({
      sync: 'ws://localhost:21234',
      origin: 'http://localhost:25173',
      project: 'collab-p4',
      scenarios: ['kill-node', 'drain-node', 'restart-redis', 'stop-postgres'],
      documents: 20,
      clientsPerDocument: 3,
      outageSeconds: 8,
    })
  })

  it('can run one scenario', () => {
    expect(parseChaosOptions([...base, '--scenario', 'kill-node']).scenarios).toEqual(['kill-node'])
  })

  it('will not break the real development stack, however it is asked', () => {
    const real = ['--sync', 'ws://localhost:1234', '--origin', 'http://localhost:5173', '--project', 'collab-editor', '--confirm-disposable']
    expect(() => parseChaosOptions(real)).toThrow(/real development stack/)
  })

  it.each([
    [['--sync', 'ws://localhost:1234', '--origin', 'http://localhost:5173', '--project', 'collab-p4'], /--confirm-disposable/],
    [['--sync', 'ws://localhost:1234', '--origin', 'http://localhost:5173', '--confirm-disposable'], /--project is required/],
    [['--sync', 'ws://localhost:1234', '--origin', 'http://localhost:5173', '--project', 'Bad Name', '--confirm-disposable'], /compose project name/],
  ])('refuses incomplete or unsafe arguments %#', (args, message) => {
    expect(() => parseChaosOptions(args)).toThrow(message)
  })

  it.each([
    [['--scenario', 'explode'], /--scenario must be one of/],
    [['--documents', '1'], /--documents must be a whole number from 2/],
    [['--clients', '1'], /--clients must be a whole number from 2/],
    [['--outage-seconds', '1'], /--outage-seconds must be a whole number from 2/],
    [['--outage-seconds', 'long'], /--outage-seconds must be a whole number/],
    [['--bogus', 'x'], /unknown option --bogus/],
  ])('rejects %j', (extra, message) => {
    expect(() => parseChaosOptions([...base, ...extra])).toThrow(message)
  })
})

describe('the load tool signs tickets the sync service accepts', () => {
  const seed = randomBytes(32).toString('base64url')

  it('mints tickets that pass the real, strict verifier', async () => {
    const minter = await createTicketMinter(seed)
    const documentId = randomUUID()
    const keys = createLocalJWKSet({ keys: [minter.publicJwk] })

    const ticket = await verifyTicket(await minter.mint({ documentId, role: 'editor', userId: 'load-1', name: 'Load 1' }), {
      keys,
      issuer: 'collab-api',
      audience: 'collab-sync',
      documentId,
    })

    expect(ticket).toMatchObject({ userId: 'load-1', name: 'Load 1', documentId, role: 'editor' })
  })

  it('names its key the way Django does (the RFC 7638 thumbprint), computed here by hand', async () => {
    const minter = await createTicketMinter(seed)
    const canonical = JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x: minter.publicJwk.x })
    expect(minter.keyId).toBe(createHash('sha256').update(canonical).digest('base64url'))
  })

  it('is refused for another document, like any ticket', async () => {
    const minter = await createTicketMinter(seed)
    const keys = createLocalJWKSet({ keys: [minter.publicJwk] })
    const token = await minter.mint({ documentId: randomUUID(), role: 'viewer', userId: 'u', name: 'U' })
    await expect(verifyTicket(token, { keys, issuer: 'collab-api', audience: 'collab-sync', documentId: randomUUID() })).rejects.toThrow()
  })

  it.each([
    ['too short', randomBytes(16).toString('base64url')],
    ['too long', randomBytes(33).toString('base64url')],
    ['not base64url', 'change-me'],
    ['empty', ''],
  ])('refuses a seed that is %s', async (_name, bad) => {
    await expect(createTicketMinter(bad)).rejects.toThrow(/32 bytes/)
  })
})
