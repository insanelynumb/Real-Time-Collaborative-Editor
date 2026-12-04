import { describe, expect, it } from 'vitest'

import { bold, doc, everything, h, link, ol, p, text, ul, viaEditor } from './fixtures.ts'
import { toPlainText } from './text.ts'
import { ExportError } from './safe.ts'

describe('toPlainText', () => {
  it('writes the document as plain words with its structure kept', () => {
    expect(toPlainText(viaEditor(everything()))).toBe(
      [
        'Quarterly plan',
        '',
        'Plain, bold, italic, underlined, struck, code, a link, red on yellow and all at once.',
        '',
        'Right aligned',
        '',
        'Justified',
        '',
        '> A quote.',
        '>',
        '> Its second paragraph.',
        '',
        '- first',
        '  - nested one',
        '  - nested two',
        '- second',
        '',
        '3. third',
        '4. fourth',
        '',
        'const a = `tick`',
        'console.log(a)',
        '',
        '-----',
        '',
        'line one',
        'line two',
        '',
      ].join('\n'),
    )
  })

  it('leaves text exactly as typed: nothing is escaped, because nothing will interpret it', () => {
    expect(toPlainText(doc(p(text('# 1. *x* <b> & [y](z)'))))).toBe('# 1. *x* <b> & [y](z)\n')
  })

  it('drops formatting and links but keeps their words', () => {
    expect(toPlainText(doc(p(text('see '), text('here', bold, link('https://example.com/')), text('!'))))).toBe('see here!\n')
  })

  it('skips empty paragraphs and is empty for an empty document', () => {
    expect(toPlainText(doc(p(text('a')), { type: 'paragraph' }, p(text('b'))))).toBe('a\n\nb\n')
    expect(toPlainText({ type: 'doc', content: [] })).toBe('')
  })

  it('numbers a list from its start, and indents a nested list under its item’s text', () => {
    expect(toPlainText(doc(ol(9, [p(text('nine')), ul([p(text('sub'))])], [p(text('ten'))])))).toBe('9. nine\n   - sub\n10. ten\n')
  })

  it('numbers items past nine without breaking the indentation of what is under them', () => {
    const items = Array.from({ length: 11 }, (_, n) => [p(text(`item ${n + 1}`))])
    const out = toPlainText(doc(ol(1, ...items)))
    expect(out).toContain('9. item 9\n10. item 10\n11. item 11\n')
  })

  it('keeps a heading as its text', () => {
    expect(toPlainText(doc(h(2, 'Title'), p(text('Body'))))).toBe('Title\n\nBody\n')
  })

  it('never throws on broken input, and refuses a non-document', () => {
    expect(() => toPlainText({ type: 'doc', content: [null, 5, { type: 'paragraph', content: [{ type: 'text', text: 7 }] }] })).not.toThrow()
    expect(() => toPlainText(null)).toThrow(ExportError)
  })

  it('refuses a document nested too deeply', () => {
    let nested: unknown = { type: 'paragraph', content: [{ type: 'text', text: 'x' }] }
    for (let level = 0; level < 5_000; level += 1) nested = { type: 'blockquote', content: [nested] }
    expect(() => toPlainText({ type: 'doc', content: [nested] })).toThrow(ExportError)
  })
})
