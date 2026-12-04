import { describe, expect, it } from 'vitest'

import {
  marksOf,
  safeAlign,
  safeColor,
  safeHref,
  safeLanguage,
  safeLevel,
  safeListType,
  safeStart,
  safeTitle,
} from './safe.ts'

describe('safeHref', () => {
  it.each([
    ['https://example.com/a?b=1&c=2#d', 'https://example.com/a?b=1&c=2#d'],
    ['http://example.com', 'http://example.com/'],
    ['  https://example.com/  ', 'https://example.com/'],
    ['mailto:someone@example.com', 'mailto:someone@example.com'],
    ['tel:+15551234567', 'tel:+15551234567'],
    ['HTTPS://EXAMPLE.COM/Path', 'https://example.com/Path'],
    ['https://example.com/a b', 'https://example.com/a%20b'],
  ])('accepts and normalises %s', (input, expected) => {
    expect(safeHref(input)).toBe(expected)
  })

  it.each([
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    '  javascript:alert(1)',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    '\u0000javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'ftp://example.com/file',
    'blob:https://example.com/1234',
    '/relative/path',
    '//evil.example/path',
    '#anchor',
    'example.com',
    'https://user:secret@example.com/',
    'https://paypal.com@evil.example/',
    'https://' + 'a'.repeat(3000),
    '',
    '   ',
  ])('refuses %j', (input) => {
    expect(safeHref(input)).toBeNull()
  })

  it.each([undefined, null, 42, {}, [], true])('refuses a non-string: %j', (input) => {
    expect(safeHref(input)).toBeNull()
  })
})

describe('safeColor', () => {
  it.each(['#fff', '#FFAA00', '#ff000080', '#f008', 'rgb(1, 2, 3)', 'rgba(1,2,3,.5)', 'hsl(10 20% 30% / 0.5)', ' #abc '])(
    'accepts %j',
    (input) => {
      expect(safeColor(input)).toBe(input.trim())
    },
  )

  it.each([
    'red',
    'red;background:url(//evil.example)',
    '#fffff',
    '#ggg',
    'url(javascript:1)',
    'rgb(1,2,3);color:red',
    'rgb(expression(alert(1)))',
    'rgb(1,2,3) !important',
    'rgb(1,2,"3")',
    '#fff"><script>',
    'var(--x)',
    'rgb(' + '1,'.repeat(30) + '1)',
    '',
  ])('refuses %j', (input) => {
    expect(safeColor(input)).toBeNull()
  })

  it.each([undefined, null, 5, {}])('refuses a non-string: %j', (input) => {
    expect(safeColor(input)).toBeNull()
  })
})

describe('the small allowlists', () => {
  it('knows the alignments (and treats left, the default, as none)', () => {
    expect(['center', 'right', 'justify'].map(safeAlign)).toEqual(['center', 'right', 'justify'])
    for (const bad of ['left', 'CENTER', 'center;x', null, 3, undefined]) expect(safeAlign(bad)).toBeNull()
  })

  it('accepts only heading levels 1 to 6 as numbers', () => {
    expect([1, 2, 3, 4, 5, 6].map(safeLevel)).toEqual([1, 2, 3, 4, 5, 6])
    for (const bad of [0, 7, -1, 1.5, '2', null, NaN]) expect(safeLevel(bad)).toBeNull()
  })

  it('accepts a list start above 1, and nothing odd', () => {
    expect(safeStart(3)).toBe(3)
    for (const bad of [1, 0, -4, 2.5, 1_000_001, '5', null, NaN, Infinity]) expect(safeStart(bad)).toBeNull()
  })

  it('accepts only the four non-default list numbering styles', () => {
    for (const good of ['a', 'A', 'i', 'I']) expect(safeListType(good)).toBe(good)
    for (const bad of ['1', 'x', '"onclick=', null, 1]) expect(safeListType(bad)).toBeNull()
  })

  it('accepts a plain language name for a code block', () => {
    for (const good of ['ts', 'c++', 'c#', 'objective-c', 'x.y_z']) expect(safeLanguage(good)).toBe(good)
    for (const bad of ['', ' ts', 'ts script', '"><script>', '`', 'a'.repeat(31), '-x', null, 5]) {
      expect(safeLanguage(bad)).toBeNull()
    }
  })

  it('keeps a link title short, on one line, and free of direction overrides', () => {
    expect(safeTitle('  The\n plan ')).toBe('The plan')
    expect(safeTitle('a\u202Eb')).toBe('a b')
    expect(safeTitle('x'.repeat(301))).toBeNull()
    expect(safeTitle('   ')).toBeNull()
    expect(safeTitle(7)).toBeNull()
  })
})

describe('marksOf', () => {
  it('reads every mark and its attributes', () => {
    expect(
      marksOf({
        type: 'text',
        text: 'x',
        marks: [
          { type: 'bold' },
          { type: 'italic' },
          { type: 'underline' },
          { type: 'strike' },
          { type: 'code' },
          { type: 'link', attrs: { href: 'https://example.com/', title: 'T' } },
          { type: 'textStyle', attrs: { color: '#ff0000', backgroundColor: '#00ff00' } },
        ],
      }),
    ).toEqual({
      bold: true,
      italic: true,
      underline: true,
      strike: true,
      code: true,
      href: 'https://example.com/',
      title: 'T',
      color: '#ff0000',
      background: '#00ff00',
    })
  })

  it('drops an unsafe link entirely, with its title, and an unsafe colour, but keeps the rest', () => {
    const marks = marksOf({
      type: 'text',
      text: 'x',
      marks: [
        { type: 'bold' },
        { type: 'link', attrs: { href: 'javascript:alert(1)', title: 'Click' } },
        { type: 'textStyle', attrs: { color: 'red;x', backgroundColor: '#00ff00' } },
      ],
    })
    expect(marks).toMatchObject({ bold: true, href: null, title: null, color: null, background: '#00ff00' })
  })

  it('ignores a mark it does not know, and survives marks that are not even objects', () => {
    expect(() => marksOf({ type: 'text', text: 'x', marks: [{ type: 'sparkle' }, null as never, 5 as never] })).not.toThrow()
    expect(marksOf({ type: 'text', text: 'x', marks: 'bold' as never })).toMatchObject({ bold: false })
  })
})
