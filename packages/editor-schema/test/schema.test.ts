import { getSchema } from '@tiptap/core'
import { describe, expect, it } from 'vitest'

import { COLLAB_FIELD, createEditorExtensions, createEmptyDoc } from '../src/index.js'

/**
 * SCHEMA CONTRACT.
 *
 * Yjs documents persist node and mark names. If this test fails you are changing the
 * document format: stored documents and connected clients on the old schema may break
 * or silently lose content. Prefer ADDING nodes/marks. Never rename or remove one
 * without a migration (see docs/adr/0002-tiptap-prosemirror-editor.md).
 */
describe('editor schema contract', () => {
  const schema = getSchema(createEditorExtensions())
  const attrNames = (kind: 'nodes' | 'marks', name: string) =>
    Object.keys(schema[kind][name]?.spec.attrs ?? {}).sort()

  it('has exactly these node types', () => {
    expect(Object.keys(schema.nodes).sort()).toEqual([
      'blockquote',
      'bulletList',
      'codeBlock',
      'doc',
      'hardBreak',
      'heading',
      'horizontalRule',
      'listItem',
      'orderedList',
      'paragraph',
      'text',
    ])
  })

  it('has exactly these mark types', () => {
    expect(Object.keys(schema.marks).sort()).toEqual([
      'bold',
      'code',
      'italic',
      'link',
      'strike',
      'textStyle',
      'underline',
    ])
  })

  it('keeps the attributes that stored content depends on', () => {
    expect(attrNames('nodes', 'heading')).toEqual(['level', 'textAlign'])
    expect(attrNames('nodes', 'paragraph')).toEqual(['textAlign'])
    expect(attrNames('marks', 'textStyle')).toEqual(['backgroundColor', 'color'])
    expect(attrNames('marks', 'link')).toEqual(['class', 'href', 'rel', 'target', 'title'])
  })

  it('uses "doc" as the top node and the Collaboration default field name', () => {
    expect(schema.topNodeType.name).toBe('doc')
    expect(COLLAB_FIELD).toBe('default')
  })
})

describe('createEmptyDoc', () => {
  it('is a valid document for the schema', () => {
    const schema = getSchema(createEditorExtensions())

    expect(() => schema.nodeFromJSON(createEmptyDoc()).check()).not.toThrow()
  })

  it('returns a new object each call, so it can never be mutated for everyone', () => {
    const doc = createEmptyDoc()
    doc.content = []

    expect(createEmptyDoc().content).toHaveLength(1)
  })
})

describe('createEditorExtensions', () => {
  it('returns a new array each call so callers can extend it safely', () => {
    const first = createEditorExtensions()
    first.push(first[0] as (typeof first)[number])

    expect(createEditorExtensions()).toHaveLength(first.length - 1)
  })
})
