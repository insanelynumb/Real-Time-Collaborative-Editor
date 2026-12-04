import type { JSONContent } from '@tiptap/core'

import { escapeHtml } from './html.ts'
import { prefixLines } from './lines.ts'
import {
  asDocument,
  attrOf,
  checkDepth,
  childrenOf,
  marksOf,
  safeAlign,
  safeLanguage,
  safeLevel,
  safeStart,
  textOf,
} from './safe.ts'

/**
 * The document as CommonMark (plus `~~strike~~`, which every common renderer understands).
 *
 * Markdown cannot say everything this editor can: there is no underline, no text colour and no
 * alignment. Rather than drop them, those are written as the inline HTML that Markdown explicitly
 * allows (`<u>`, `<span style>`, `<div align>`), so a renderer that supports HTML keeps them and one
 * that does not still shows the text. Everything else maps to ordinary Markdown.
 *
 * The hard part of writing Markdown is not the markers, it is the TEXT: a paragraph that happens to
 * start with "1." or "#", or contain "*", must not turn into a list, a heading or italics. Every
 * piece of text is therefore escaped, and the first character of every line is checked.
 */

const SPECIAL = /[\\`*_[\]<>~]/g

function escapeText(text: string): string {
  return text
    .replace(/\r\n|\r|\n/g, ' ')
    .replace(SPECIAL, '\\$&')
    .replace(/&(?=#?[a-z0-9]+;)/gi, '\\&') // `&copy;` written as text must not become a ©
}

/** Backslash-escape what would turn a line of text into a block (heading, quote, list, rule). */
function escapeLineStarts(markdown: string): string {
  return markdown
    .split('\n')
    .map((line) =>
      line
        .replace(/^[ \t]+/, (spaces) => '\u00a0'.repeat(spaces.length)) // 4 spaces or a tab would make it a code block
        .replace(/^([#>+\-=|:])/, '\\$1')
        .replace(/^(\d{1,9})([.)])/, '$1\\$2'),
    )
    .join('\n')
}

/** `**x**`, with any space at the edges moved outside: `** x **` is not bold in Markdown. */
function wrap(text: string, open: string, close = open): string {
  const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(text)
  const lead = match?.[1] ?? ''
  const inner = match?.[2] ?? ''
  const trail = match?.[3] ?? ''
  return inner === '' ? text : `${lead}${open}${inner}${close}${trail}`
}

function longestRun(text: string, char: string): number {
  let longest = 0
  let current = 0
  for (const c of text) {
    current = c === char ? current + 1 : 0
    if (current > longest) longest = current
  }
  return longest
}

function renderText(node: JSONContent): string {
  const text = textOf(node)
  if (text === '') return ''
  const marks = marksOf(node)

  let markdown: string
  if (marks.code) {
    const flat = text.replace(/\r\n|\r|\n/g, ' ')
    const fence = '`'.repeat(longestRun(flat, '`') + 1)
    const pad = /^[ `]|[ `]$/.test(flat) ? ' ' : ''
    markdown = `${fence}${pad}${flat}${pad}${fence}`
  } else {
    markdown = escapeText(text)
  }

  if (marks.bold) markdown = wrap(markdown, '**')
  if (marks.italic) markdown = wrap(markdown, '*')
  if (marks.underline) markdown = wrap(markdown, '<u>', '</u>')
  if (marks.strike) markdown = wrap(markdown, '~~')

  const style: string[] = []
  if (marks.color !== null) style.push(`color:${marks.color}`)
  if (marks.background !== null) style.push(`background-color:${marks.background}`)
  if (style.length > 0) markdown = wrap(markdown, `<span style="${escapeHtml(style.join(';'))}">`, '</span>')

  if (marks.href !== null) {
    const destination = /[()]/.test(marks.href) ? `<${marks.href}>` : marks.href
    // Entities are decoded in link titles by CommonMark, so < and > can be written without ever
    // appearing as markup in the file.
    const title =
      marks.title === null
        ? ''
        : ` "${marks.title
            .replace(/[\\"]/g, '\\$&')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')}"`
    markdown = `[${markdown}](${destination}${title})`
  }
  return markdown
}

function renderInline(nodes: JSONContent[], depth: number, lineBreak: string): string {
  checkDepth(depth)
  let markdown = ''
  for (const node of nodes) {
    if (node.type === 'text') markdown += renderText(node)
    else if (node.type === 'hardBreak') markdown += lineBreak
    else markdown += renderInline(childrenOf(node), depth + 1, lineBreak)
  }
  return markdown
}

function withAlignment(markdown: string, node: JSONContent): string {
  const align = safeAlign(attrOf(node, 'textAlign'))
  // Blank lines inside the <div> are what make a renderer read the middle as Markdown, not as HTML.
  return align === null ? markdown : `<div align="${align}">\n\n${markdown}\n\n</div>`
}

const isList = (node: JSONContent): boolean => node.type === 'bulletList' || node.type === 'orderedList'

/** A list is "tight" (no blank lines between items) when every item is one paragraph plus at most one sub-list. */
function isTight(items: JSONContent[]): boolean {
  return items.every((item) => {
    const parts = childrenOf(item)
    const rest = parts.slice(1)
    return (parts[0]?.type === 'paragraph' || parts.length === 0) && rest.length <= 1 && rest.every(isList)
  })
}

function renderList(node: JSONContent, ordered: boolean, depth: number): string {
  const items = childrenOf(node)
  const tight = isTight(items)
  const start = ordered ? (safeStart(attrOf(node, 'start')) ?? 1) : 0
  return items
    .map((item, index) => {
      const marker = ordered ? `${start + index}. ` : '- '
      const body = joinBlocks(childrenOf(item), depth + 1, tight ? '\n' : '\n\n')
      return prefixLines(body, marker, ' '.repeat(marker.length))
    })
    .join(tight ? '\n' : '\n\n')
}

function renderBlock(node: JSONContent, depth: number): string {
  checkDepth(depth)
  const content = childrenOf(node)

  switch (node.type) {
    case 'paragraph': {
      const inline = renderInline(content, depth + 1, '\\\n').replace(/^(?:\\\n)+|(?:\\\n)+$/g, '')
      return inline.trim() === '' ? '' : withAlignment(escapeLineStarts(inline), node)
    }

    case 'heading': {
      const level = safeLevel(attrOf(node, 'level'))
      const inline = renderInline(content, depth + 1, ' ').trim()
      if (inline === '') return ''
      if (level === null) return withAlignment(escapeLineStarts(inline), node)
      return withAlignment(`${'#'.repeat(level)} ${inline.replace(/(#+)$/, '\\$1')}`, node)
    }

    case 'blockquote': {
      const body = joinBlocks(content, depth + 1, '\n\n')
      return body === '' ? '' : prefixLines(body, '> ', '> ')
    }

    case 'bulletList':
      return renderList(node, false, depth + 1)

    case 'orderedList':
      return renderList(node, true, depth + 1)

    case 'codeBlock': {
      const code = content.map(textOf).join('')
      const fence = '`'.repeat(Math.max(3, longestRun(code, '`') + 1))
      return `${fence}${safeLanguage(attrOf(node, 'language')) ?? ''}\n${code}\n${fence}`
    }

    case 'horizontalRule':
      return '---'

    default:
      return joinBlocks(content, depth + 1, '\n\n')
  }
}

function joinBlocks(nodes: JSONContent[], depth: number, separator: string): string {
  checkDepth(depth)
  const parts: string[] = []
  let previous: JSONContent | undefined
  for (const node of nodes) {
    const markdown = renderBlock(node, depth)
    if (markdown === '') continue
    // Two lists in a row would be read back as ONE list; a comment between them keeps them apart.
    if (previous !== undefined && isList(previous) && previous.type === node.type) parts.push('<!-- -->')
    parts.push(markdown)
    previous = node
  }
  return parts.join(separator)
}

export function toMarkdown(input: unknown): string {
  const markdown = joinBlocks(childrenOf(asDocument(input)), 0, '\n\n')
  return markdown === '' ? '' : `${markdown}\n`
}
