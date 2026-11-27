import { randomUUID } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { isDocumentId } from '../src/index.js'

describe('isDocumentId', () => {
  it('accepts a freshly generated random (v4) UUID', () => {
    for (let i = 0; i < 50; i++) expect(isDocumentId(randomUUID())).toBe(true)
  })

  it('accepts a real legacy room id', () => {
    expect(isDocumentId('92238aaf-14af-4afd-b598-b6fba615ae83')).toBe(true)
  })

  it.each([
    ['uppercase, which would split one database row into two live documents', '92238AAF-14AF-4AFD-B598-B6FBA615AE83'],
    ['mixed case', '92238aaf-14AF-4afd-b598-b6fba615ae83'],
    ['empty', ''],
    ['not a uuid', 'favicon.ico'],
    ['a path traversal attempt', '../../etc/passwd'],
    ['surrounding whitespace', ' 92238aaf-14af-4afd-b598-b6fba615ae83 '],
    ['a trailing newline', '92238aaf-14af-4afd-b598-b6fba615ae83\n'],
    ['no hyphens', '92238aaf14af4afdb598b6fba615ae83'],
    ['an invalid version digit', '92238aaf-14af-0afd-b598-b6fba615ae83'],
    ['an invalid variant digit', '92238aaf-14af-4afd-c598-b6fba615ae83'],
    ['a very long string', 'a'.repeat(100_000)],
  ])('rejects %s', (_label, value) => {
    expect(isDocumentId(value)).toBe(false)
  })
})
