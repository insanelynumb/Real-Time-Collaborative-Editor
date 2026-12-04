import { COLLAB_FIELD, createEditorExtensions } from '@collab/editor-schema'
import { TiptapTransformer } from '@hocuspocus/transformer'
import * as Y from 'yjs'
import { describe, expect, it } from 'vitest'

import { KeyedQueue, normalizeLabel, stateToContent } from '../src/versions.js'
import { docOf, paragraph } from './helpers/history.js'

describe('normalizeLabel', () => {
  it('keeps an ordinary name as it is', () => {
    expect(normalizeLabel('Draft for review')).toBe('Draft for review')
  })

  it('trims and collapses whitespace, including line breaks and tabs, to one line', () => {
    expect(normalizeLabel('  Draft \n\n for\treview  ')).toBe('Draft for review')
  })

  it('refuses a name with nothing visible in it', () => {
    expect(normalizeLabel('')).toBeNull()
    expect(normalizeLabel('   \n\t ')).toBeNull()
    expect(normalizeLabel('\u200B\u2060\uFEFF')).toBeNull() // zero-width characters only
  })

  it('removes direction overrides, which can make a name read as something else', () => {
    expect(normalizeLabel('final\u202Egnp.exe')).toBe('final gnp.exe')
    expect(normalizeLabel('a\u2066b\u2069c')).toBe('a b c')
  })

  it('counts characters, not UTF-16 units: 100 emoji is allowed, 101 is not', () => {
    expect(normalizeLabel('😀'.repeat(100))).not.toBeNull()
    expect(normalizeLabel('😀'.repeat(101))).toBeNull()
  })

  it('normalises to NFC so the same name typed two ways is one name', () => {
    expect(normalizeLabel('e\u0301')).toBe('\u00e9')
  })

  it('keeps joiners that real scripts and emoji need', () => {
    const family = '👨‍👩‍👧'
    expect(normalizeLabel(family)).toBe(family)
  })
})

describe('KeyedQueue', () => {
  const gate = () => {
    let open!: () => void
    const opened = new Promise<void>((resolve) => (open = resolve))
    return { open, opened }
  }

  it('runs tasks for one key strictly one after another', async () => {
    const queue = new KeyedQueue(10)
    const log: string[] = []
    const first = gate()

    const a = queue.run('doc', async () => {
      log.push('a starts')
      await first.opened
      log.push('a ends')
    })
    const b = queue.run('doc', () => {
      log.push('b runs')
      return Promise.resolve()
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(log).toEqual(['a starts']) // b is waiting

    first.open()
    await Promise.all([a, b])
    expect(log).toEqual(['a starts', 'a ends', 'b runs'])
  })

  it('does not make different keys wait for each other', async () => {
    const queue = new KeyedQueue(10)
    const stuck = gate()
    void queue.run('one', () => stuck.opened)

    await expect(queue.run('two', () => Promise.resolve('done'))).resolves.toBe('done')
    stuck.open()
  })

  it('refuses a task once too many are waiting, and accepts again as they finish', async () => {
    const queue = new KeyedQueue(2)
    const stuck = gate()
    const first = queue.run('doc', () => stuck.opened)
    const second = queue.run('doc', () => Promise.resolve())

    await expect(queue.run('doc', () => Promise.resolve())).rejects.toMatchObject({ code: 'busy' })

    stuck.open()
    await Promise.all([first, second])
    await expect(queue.run('doc', () => Promise.resolve('again'))).resolves.toBe('again')
  })

  it('carries on after a task fails, and reports that task’s failure to its own caller only', async () => {
    const queue = new KeyedQueue(10)
    const failing = queue.run('doc', () => Promise.reject(new Error('boom')))
    const next = queue.run('doc', () => Promise.resolve('still runs'))

    await expect(failing).rejects.toThrow('boom')
    await expect(next).resolves.toBe('still runs')
  })

  it('forgets a key once its tasks are done, so keys cannot accumulate', async () => {
    const queue = new KeyedQueue(10)
    await Promise.all(Array.from({ length: 50 }, (_, n) => queue.run(`doc-${n}`, () => Promise.resolve())))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(queue.size).toBe(0)
  })
})

describe('stateToContent', () => {
  const stateOf = (json: Parameters<typeof TiptapTransformer.toYdoc>[0]): Uint8Array =>
    Y.encodeStateAsUpdate(TiptapTransformer.toYdoc(json, COLLAB_FIELD, createEditorExtensions()))

  it('turns saved bytes into the document, in ProseMirror’s canonical form', () => {
    const content = stateToContent(stateOf(docOf(paragraph('hello', [{ type: 'bold' }]))))

    expect(content).toEqual({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          attrs: { textAlign: null },
          content: [{ type: 'text', text: 'hello', marks: [{ type: 'bold' }] }],
        },
      ],
    })
  })

  it('refuses bytes that are not a Yjs update', () => {
    expect(() => stateToContent(new Uint8Array([1, 2, 3, 4, 5]))).toThrow(/cannot be read/)
  })

  it('refuses a document that uses a node our editor does not have', () => {
    const doc = new Y.Doc()
    doc.getXmlFragment(COLLAB_FIELD).insert(0, [new Y.XmlElement('script')])
    expect(() => stateToContent(Y.encodeStateAsUpdate(doc))).toThrow(/cannot be read/)
  })

  it('refuses a document that is structurally invalid (nothing in it at all)', () => {
    expect(() => stateToContent(Y.encodeStateAsUpdate(new Y.Doc()))).toThrow(/cannot be read/)
  })
})
