import { createEditorExtensions } from '@collab/editor-schema'
import { getSchema, type JSONContent } from '@tiptap/core'
import { describe, expect, it } from 'vitest'

import { everything, viaEditor } from './fixtures.ts'
import { exportDocument, EXPORT_FORMATS, SUPPORTED_MARKS, SUPPORTED_NODES } from './index.ts'

/**
 * THE CONTRACT BETWEEN THE EDITOR AND THE EXPORTERS.
 *
 * The exporters are hand-written, so they only know the nodes, marks and attributes they were written
 * for. If the editor gains one (a table, a task list, an image, a new attribute), an export would
 * silently drop it. These tests fail the moment the schema and the exporters disagree, which forces
 * whoever adds a feature to the editor to decide, on purpose, how each format shows it.
 */

const schema = getSchema(createEditorExtensions())

describe('the exporters cover the whole editor schema', () => {
  it('handles every node type the editor has, and no others', () => {
    expect(Object.keys(schema.nodes).sort()).toEqual([...SUPPORTED_NODES].sort())
  })

  it('handles every mark type the editor has, and no others', () => {
    expect(Object.keys(schema.marks).sort()).toEqual([...SUPPORTED_MARKS].sort())
  })

  // For each node and mark: the attributes the exporters read, and the ones they ignore on purpose.
  // A new attribute is in neither list, so this fails until someone decides what it means in an export.
  const READ: Record<string, string[]> = {
    paragraph: ['textAlign'],
    heading: ['level', 'textAlign'],
    orderedList: ['start', 'type'],
    codeBlock: ['language'],
    link: ['href', 'title'],
    textStyle: ['backgroundColor', 'color'],
  }
  // The link's target, rel and class are not copied to exports: an exported link always opens as a
  // plain, safe link (see safe.ts).
  const IGNORED: Record<string, string[]> = { link: ['class', 'rel', 'target'] }

  it.each([
    ...Object.keys(schema.nodes).map((name) => ['node', name, schema.nodes[name]?.spec.attrs] as const),
    ...Object.keys(schema.marks).map((name) => ['mark', name, schema.marks[name]?.spec.attrs] as const),
  ])('every attribute of the %s "%s" is read or deliberately ignored', (_kind, name, attrs) => {
    const known = new Set([...(READ[name] ?? []), ...(IGNORED[name] ?? [])])
    for (const attribute of Object.keys(attrs ?? {})) {
      expect(known.has(attribute), `${name}.${attribute} is not handled by the exporters`).toBe(true)
    }
  })

  it('has a test document that really uses every node and mark, so these tests mean something', () => {
    const used = new Set<string>()
    const visit = (node: JSONContent): void => {
      if (node.type) used.add(node.type)
      for (const mark of node.marks ?? []) used.add(mark.type)
      node.content?.forEach(visit)
    }
    visit(viaEditor(everything()))
    for (const name of [...Object.keys(schema.nodes), ...Object.keys(schema.marks)]) {
      expect(used.has(name), `the "everything" fixture does not use ${name}`).toBe(true)
    }
  })

  it.each(EXPORT_FORMATS.map((format) => format.id))('keeps every word of the document in the %s export', (format) => {
    const words = ['Quarterly', 'plan', 'bold', 'italic', 'underlined', 'struck', 'code', 'link', 'red', 'yellow', 'quote', 'nested', 'second', 'third', 'fourth', 'tick', 'line']
    const { content } = exportDocument(format, viaEditor(everything()), 'Plan')
    for (const word of words) expect(content, word).toContain(word)
  })
})

describe('exportDocument', () => {
  const json = viaEditor(everything())

  it.each([
    ['html', 'Plan: Q3', 'Plan Q3.html', 'text/html', '<!doctype html>'],
    ['markdown', 'Plan: Q3', 'Plan Q3.md', 'text/markdown', '<div align="center">'],
    ['text', 'Plan: Q3', 'Plan Q3.txt', 'text/plain', 'Quarterly plan'],
  ] as const)('exports %s with a safe file name', (format, title, filename, mime, start) => {
    const file = exportDocument(format, json, title)
    expect(file).toMatchObject({ filename, mime })
    expect(file.content.startsWith(start)).toBe(true)
  })

  it('names a file made from an untitled document sensibly', () => {
    expect(exportDocument('text', json, '').filename).toBe('document.txt')
  })

  it('refuses a format it does not have', () => {
    expect(() => exportDocument('pdf' as never, json, 'x')).toThrow(/unknown export format/)
  })

  it('lists exactly the formats it can produce, each with a distinct extension', () => {
    expect(EXPORT_FORMATS.map((format) => format.id)).toEqual(['html', 'markdown', 'text'])
    expect(new Set(EXPORT_FORMATS.map((format) => format.extension)).size).toBe(EXPORT_FORMATS.length)
  })
})
