import { createEditorExtensions, createEmptyDoc } from '@collab/editor-schema'
import { getSchema, type JSONContent } from '@tiptap/core'
import { generateJSON } from '@tiptap/html/server'

import { normalizeQuillHtml } from './quill-html.js'

const schema = getSchema(createEditorExtensions())

/** The HTML parser reports "no value" as '' where the editor itself uses null. Make them agree. */
function emptyStringsToNull(node: JSONContent): JSONContent {
  const clean = (attrs: Record<string, unknown> | undefined) =>
    attrs && Object.fromEntries(Object.entries(attrs).map(([key, value]) => [key, value === '' ? null : value]))

  return {
    ...node,
    ...(node.attrs ? { attrs: clean(node.attrs) } : {}),
    ...(node.marks ? { marks: node.marks.map((mark) => ({ ...mark, ...(mark.attrs ? { attrs: clean(mark.attrs) } : {}) })) } : {}),
    ...(node.content ? { content: node.content.map(emptyStringsToNull) } : {}),
  }
}

/**
 * Convert one legacy Quill HTML snapshot into a Tiptap document.
 *
 * The HTML is UNTRUSTED: the legacy app saved whatever a client sent, unsanitised. Parsing it
 * with our schema is what makes it safe: any tag, attribute or protocol the schema does not
 * define (script, iframe, event handlers, javascript: links) is dropped by the parser.
 */
export function quillHtmlToDoc(html: string): JSONContent {
  const doc = emptyStringsToNull(generateJSON(normalizeQuillHtml(html), createEditorExtensions()))

  // Anything that does not validate against the schema must fail loudly here, not later in a browser.
  schema.nodeFromJSON(doc).check()

  return doc.content && doc.content.length > 0 ? doc : createEmptyDoc()
}
