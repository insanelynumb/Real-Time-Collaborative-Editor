import type { JSONContent } from '@tiptap/core'

/**
 * What every exporter shares: the list of document features they must handle, and the checks that
 * make hostile content harmless.
 *
 * WHY THE CHECKS ARE HERE. The content being exported was written by other people (anyone with edit
 * access), so it is untrusted, even though a live editor only produces schema-valid documents. An
 * exported file leaves the app's protections behind: opened from disk, a link with a `javascript:`
 * address or a colour such as `red;background:url(//evil)` would run or load in the context of
 * whatever opens it. So every value that reaches the output is checked against an allowlist HERE, in
 * one place, and anything that fails the check is left out. The text is kept, the unsafe extra is not.
 */

/** Every node type the editor can produce. A contract test fails if the schema gains one not listed. */
export const SUPPORTED_NODES = [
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
] as const

export const SUPPORTED_MARKS = ['bold', 'code', 'italic', 'link', 'strike', 'textStyle', 'underline'] as const

export type Align = 'center' | 'right' | 'justify'

/** Nested deeper than any person writes. A hostile document could otherwise exhaust the call stack. */
export const MAX_DEPTH = 100

export class ExportError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ExportError'
  }
}

export function childrenOf(node: JSONContent): JSONContent[] {
  return Array.isArray(node.content) ? node.content.filter((child) => typeof child === 'object' && child !== null) : []
}

export function textOf(node: JSONContent): string {
  return typeof node.text === 'string' ? node.text : ''
}

export function attrOf(node: { attrs?: Record<string, unknown> | undefined }, name: string): unknown {
  const attrs = node.attrs
  return typeof attrs === 'object' && attrs !== null ? attrs[name] : undefined
}

export function checkDepth(depth: number): void {
  if (depth > MAX_DEPTH) throw new ExportError('This document is nested too deeply to export.')
}

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:'])

/**
 * A link address that is safe to put in an exported file, normalised; otherwise `null` (and the
 * caller keeps the link's text but drops the link). Only absolute http, https, mailto and tel
 * addresses: a relative address means nothing in a file saved elsewhere, and anything else
 * (`javascript:`, `data:`, `file:`, `vbscript:`...) is a way to run or read something.
 */
export function safeHref(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2_048) return null
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    return null
  }
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) return null
  // `https://paypal.com@evil.example` shows one host and goes to another. No credentials in links.
  if (url.username !== '' || url.password !== '') return null
  return url.href
}

const HEX_COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i
// Only digits and the separators a colour function uses: nothing that can close a quote, start a
// second declaration, or call another function.
const FUNCTIONAL_COLOR = /^(?:rgb|hsl)a?\([0-9., %/]{1,40}\)$/i

/** A CSS colour that cannot do anything but be a colour, or `null`. */
export function safeColor(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  return HEX_COLOR.test(value) || FUNCTIONAL_COLOR.test(value) ? value : null
}

export function safeAlign(raw: unknown): Align | null {
  return raw === 'center' || raw === 'right' || raw === 'justify' ? raw : null
}

export function safeLevel(raw: unknown): 1 | 2 | 3 | 4 | 5 | 6 | null {
  return raw === 1 || raw === 2 || raw === 3 || raw === 4 || raw === 5 || raw === 6 ? raw : null
}

/** The number an ordered list starts at, when it is not the default of 1. */
export function safeStart(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 1 && raw <= 1_000_000 ? raw : null
}

const LIST_TYPES = new Set(['a', 'A', 'i', 'I'])
/** The numbering style of an ordered list, when it is not the default of 1. */
export function safeListType(raw: unknown): string | null {
  return typeof raw === 'string' && LIST_TYPES.has(raw) ? raw : null
}

const LANGUAGE = /^[a-z0-9][a-z0-9+#._-]{0,29}$/i
export function safeLanguage(raw: unknown): string | null {
  return typeof raw === 'string' && LANGUAGE.test(raw) ? raw : null
}

/** One link title, kept short and on one line. */
export function safeTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, ' ').replace(/\s+/g, ' ').trim()
  return cleaned.length > 0 && cleaned.length <= 300 ? cleaned : null
}

export interface TextMarks {
  bold: boolean
  italic: boolean
  strike: boolean
  underline: boolean
  code: boolean
  href: string | null
  title: string | null
  color: string | null
  background: string | null
}

/** The marks on one piece of text, reduced to values that are safe to write out. */
export function marksOf(node: JSONContent): TextMarks {
  const result: TextMarks = {
    bold: false,
    italic: false,
    strike: false,
    underline: false,
    code: false,
    href: null,
    title: null,
    color: null,
    background: null,
  }
  for (const mark of Array.isArray(node.marks) ? node.marks : []) {
    if (typeof mark !== 'object' || mark === null) continue
    switch (mark.type) {
      case 'bold':
        result.bold = true
        break
      case 'italic':
        result.italic = true
        break
      case 'strike':
        result.strike = true
        break
      case 'underline':
        result.underline = true
        break
      case 'code':
        result.code = true
        break
      case 'link':
        result.href = safeHref(attrOf(mark, 'href'))
        result.title = result.href === null ? null : safeTitle(attrOf(mark, 'title'))
        break
      case 'textStyle':
        result.color = safeColor(attrOf(mark, 'color'))
        result.background = safeColor(attrOf(mark, 'backgroundColor'))
        break
      default:
        break // a mark this exporter does not know: the text is kept, the mark is not
    }
  }
  return result
}

/** The document root, or an error the person can read: the exporters work on `unknown` JSON. */
export function asDocument(input: unknown): JSONContent {
  if (typeof input !== 'object' || input === null || (input as JSONContent).type !== 'doc') {
    throw new ExportError('There is no document to export.')
  }
  return input
}
