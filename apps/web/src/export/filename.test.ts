import { describe, expect, it } from 'vitest'

import { exportFilename, safeFilenameBase } from './filename.ts'

describe('safeFilenameBase', () => {
  it.each([
    ['Quarterly plan', 'Quarterly plan'],
    ['Plan: Q3?', 'Plan Q3'],
    ['../../etc/passwd', 'etc passwd'],
    ['a\\b/c', 'a b c'],
    ['  lots   of   space  ', 'lots of space'],
    ['.hidden', 'hidden'],
    ['...', 'document'],
    ['name...', 'name'],
    ['trailing dot.', 'trailing dot'],
    ['', 'document'],
    ['   ', 'document'],
    ['😀 Launch notes', '😀 Launch notes'],
    ['Zoë’s plan', 'Zoë’s plan'],
    ['a\u0000b\u0007c', 'abc'],
    ['report\u202Egnp.exe', 'reportgnp.exe'],
    ['CON', '_CON'],
    ['nul', '_nul'],
    ['COM1', '_COM1'],
    ['con.backup', '_con.backup'],
    ['CONSOLE', 'CONSOLE'],
  ])('%j becomes %j', (title, expected) => {
    expect(safeFilenameBase(title)).toBe(expected)
  })

  it('caps the length by characters, never splitting an emoji', () => {
    const name = safeFilenameBase('😀'.repeat(200))
    expect([...name]).toHaveLength(80)
    expect(name).toBe('😀'.repeat(80))
  })

  it('never produces a name with a path separator or a leading dot, whatever it is given', () => {
    for (const hostile of ['/etc/passwd', '..\\..\\windows', '.../x', './x', 'a/../b', '\u2024\u2024/x']) {
      const name = safeFilenameBase(hostile)
      expect(name).not.toMatch(/[\\/:*?"<>|]/)
      expect(name.startsWith('.')).toBe(false)
      expect(name).not.toBe('')
    }
  })
})

describe('exportFilename', () => {
  it('adds the extension', () => {
    expect(exportFilename('Plan: Q3?', 'md')).toBe('Plan Q3.md')
    expect(exportFilename('', 'html')).toBe('document.html')
  })
})
