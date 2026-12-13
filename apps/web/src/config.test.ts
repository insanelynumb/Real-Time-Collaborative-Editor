import { describe, expect, it } from 'vitest'

import { SYNC_URL, syncUrlFor } from './config.ts'

describe('syncUrlFor', () => {
  const ID = '92238aaf-14af-4afd-b598-b6fba615ae83'

  it('is the service URL followed by the document id, which is what the router hashes', () => {
    expect(syncUrlFor(ID)).toBe(`${SYNC_URL.replace(/\/+$/, '')}/${ID}`)
    expect(new URL(syncUrlFor(ID)).pathname).toBe(`/${ID}`)
  })

  it('never produces a double slash, however the base URL was written', () => {
    expect(syncUrlFor(ID)).not.toMatch(/[^:]\/\//)
  })

  it('writes a hostile id as one harmless path segment, never as extra path or query', () => {
    const url = new URL(syncUrlFor('../x?y=1#z'))
    expect(url.search).toBe('')
    expect(url.hash).toBe('')
    expect(url.pathname.split('/').filter(Boolean)).toHaveLength(1)
  })
})
