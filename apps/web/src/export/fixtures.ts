import { createEditorExtensions } from '@collab/editor-schema'
import { Editor, type JSONContent } from '@tiptap/core'
import { expect } from 'vitest'

/** Test support for the exporters: documents as the real editor produces them. */

/** What a real editor makes of this content: defaults filled in (`textAlign: null`), exactly as the app sees it. */
export function viaEditor(content: JSONContent): JSONContent {
  const editor = new Editor({ extensions: createEditorExtensions(), content })
  try {
    return editor.getJSON()
  } finally {
    editor.destroy()
  }
}

export const text = (value: string, ...marks: NonNullable<JSONContent['marks']>): JSONContent => ({
  type: 'text',
  text: value,
  ...(marks.length > 0 ? { marks } : {}),
})
export const p = (...content: JSONContent[]): JSONContent => ({ type: 'paragraph', content })
export const doc = (...content: JSONContent[]): JSONContent => ({ type: 'doc', content })
export const h = (level: number, value: string, textAlign?: string): JSONContent => ({
  type: 'heading',
  attrs: { level, ...(textAlign ? { textAlign } : {}) },
  content: [text(value)],
})
export const ul = (...items: JSONContent[][]): JSONContent => ({
  type: 'bulletList',
  content: items.map((blocks) => ({ type: 'listItem', content: blocks })),
})
export const ol = (start: number, ...items: JSONContent[][]): JSONContent => ({
  type: 'orderedList',
  attrs: { start },
  content: items.map((blocks) => ({ type: 'listItem', content: blocks })),
})
export const bold = { type: 'bold' }
export const italic = { type: 'italic' }
export const underline = { type: 'underline' }
export const strike = { type: 'strike' }
export const code = { type: 'code' }
export const link = (href: string, title?: string) => ({
  type: 'link',
  attrs: { href, ...(title ? { title } : {}) },
})
export const colour = (color?: string, backgroundColor?: string) => ({
  type: 'textStyle',
  attrs: { ...(color ? { color } : {}), ...(backgroundColor ? { backgroundColor } : {}) },
})

/** Strings that have been used to attack documents, pages and file names. */
export const NASTY: readonly string[] = [
  '<script>alert(1)</script>',
  '"><img src=x onerror=alert(1)>',
  "'><svg onload=alert(1)>",
  'javascript:alert(1)',
  'JaVaScRiPt:alert(1)',
  'data:text/html;base64,PHNjcmlwdD4=',
  '</style><script>alert(1)</script>',
  '</title><script>alert(1)</script>',
  'red;background:url(//evil.example/x)',
  'expression(alert(1))',
  '" onmouseover="alert(1)',
  "' onfocus='alert(1)",
  '&lt;script&gt;alert(1)&lt;/script&gt;',
  '<!--',
  ']]>',
  '{{7*7}}',
  '${alert(1)}',
  '\u0000',
  '\u202Egnp.exe',
  '../../etc/passwd',
]

/** A document that puts `s` into every place a value can go: text, every attribute, and every type name. */
export function hostileDocument(s: string): JSONContent {
  const word = (value: string): JSONContent => ({ type: 'text', text: value })
  return {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        attrs: { textAlign: s },
        content: [
          word(s),
          { type: 'text', text: s, marks: [{ type: 'link', attrs: { href: s, title: s, target: s, rel: s, class: s } }] },
          { type: 'text', text: s, marks: [{ type: 'link', attrs: { href: `https://example.com/${s}`, title: s } }] },
          { type: 'text', text: s, marks: [{ type: 'textStyle', attrs: { color: s, backgroundColor: s } }] },
          { type: 'text', text: s, marks: [{ type: s }, { type: 'bold' }] },
          { type: s, content: [word(s)] },
        ],
      },
      { type: 'heading', attrs: { level: s, textAlign: s }, content: [word(s)] },
      { type: 'heading', attrs: { level: 2 }, content: [word(s)] },
      { type: 'orderedList', attrs: { start: s, type: s }, content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [word(s)] }] }] },
      { type: 'codeBlock', attrs: { language: s }, content: [word(s)] },
      { type: 'blockquote', content: [{ type: 'paragraph', content: [word(s)] }] },
      { type: s, attrs: { [s]: s }, content: [{ type: 'paragraph', content: [word(s)] }] },
    ],
  }
}

const SAFE_ATTRIBUTES = new Set(['href', 'rel', 'title', 'style', 'start', 'type', 'class', 'align'])
const SAFE_STYLE = /^(?:text-align:(?:center|right|justify)|color:[^;"'()]+(?:;background-color:[^;"'()]+)?|background-color:[^;"'()]+)$/
const FORBIDDEN_ELEMENTS = 'script,iframe,object,embed,img,link,base,form,input,button,svg,math,video,audio,style,meta,source,frame'

/**
 * The properties that make an exported page harmless, checked on the page as a browser would parse it:
 * nothing that can run or load anything, no event handlers, and every attribute one we wrote on purpose.
 */
export function expectInert(html: string): void {
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  expect(parsed.body.querySelectorAll(FORBIDDEN_ELEMENTS)).toHaveLength(0)
  for (const element of parsed.body.querySelectorAll('*')) {
    for (const attribute of Array.from(element.attributes)) {
      expect(SAFE_ATTRIBUTES.has(attribute.name), `attribute ${attribute.name} on <${element.tagName}>`).toBe(true)
      if (attribute.name === 'href') {
        expect(element.tagName).toBe('A')
        expect(/^(?:https?:|mailto:|tel:)/i.test(attribute.value), `href ${attribute.value}`).toBe(true)
      }
      if (attribute.name === 'style') expect(SAFE_STYLE.test(attribute.value), `style ${attribute.value}`).toBe(true)
      if (attribute.name === 'class') expect(/^language-[a-z0-9][a-z0-9+#._-]*$/i.test(attribute.value)).toBe(true)
    }
  }
}

/** One document that uses every node and every mark the editor has. */
export function everything(): JSONContent {
  return doc(
    h(1, 'Quarterly plan', 'center'),
    p(
      text('Plain, '),
      text('bold', bold),
      text(', '),
      text('italic', italic),
      text(', '),
      text('underlined', underline),
      text(', '),
      text('struck', strike),
      text(', '),
      text('code', code),
      text(', a '),
      text('link', link('https://example.com/plan?a=1&b=2', 'The plan')),
      text(', '),
      text('red on yellow', colour('#ff0000', '#ffff00')),
      text(' and '),
      text('all at once', bold, italic, underline, strike, link('https://example.com/')),
      text('.'),
    ),
    { ...p(text('Right aligned')), attrs: { textAlign: 'right' } },
    { ...p(text('Justified')), attrs: { textAlign: 'justify' } },
    { type: 'blockquote', content: [p(text('A quote.')), p(text('Its second paragraph.'))] },
    ul([p(text('first')), ul([p(text('nested one'))], [p(text('nested two'))])], [p(text('second'))]),
    ol(3, [p(text('third'))], [p(text('fourth'))]),
    { type: 'codeBlock', attrs: { language: 'ts' }, content: [text('const a = `tick`\nconsole.log(a)')] },
    { type: 'horizontalRule' },
    p(text('line one'), { type: 'hardBreak' }, text('line two')),
  )
}
