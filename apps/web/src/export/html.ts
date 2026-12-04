import type { JSONContent } from '@tiptap/core'

import {
  asDocument,
  attrOf,
  checkDepth,
  childrenOf,
  marksOf,
  safeAlign,
  safeLanguage,
  safeLevel,
  safeListType,
  safeStart,
  textOf,
} from './safe.ts'

/**
 * Our own ProseMirror-JSON to HTML serializer (ADR 0013).
 *
 * Not Tiptap's `generateHTML`: that needs a DOM, runs the editor's render rules (which copy attributes
 * such as a link's `href` and `class` straight through) and gives us no place to put an allowlist.
 * The output of THIS file is a file people keep, email and open in other programs, so every attribute
 * value that reaches it is checked first (see safe.ts) and every piece of text is escaped.
 */

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;'
      case '<':
        return '&lt;'
      case '>':
        return '&gt;'
      case '"':
        return '&quot;'
      default:
        return '&#39;'
    }
  })
}

function renderText(node: JSONContent): string {
  const text = textOf(node)
  if (text === '') return ''
  const marks = marksOf(node)

  let html = escapeHtml(text)
  if (marks.code) html = `<code>${html}</code>`
  if (marks.bold) html = `<strong>${html}</strong>`
  if (marks.italic) html = `<em>${html}</em>`
  if (marks.underline) html = `<u>${html}</u>`
  if (marks.strike) html = `<s>${html}</s>`

  const style: string[] = []
  if (marks.color !== null) style.push(`color:${marks.color}`)
  if (marks.background !== null) style.push(`background-color:${marks.background}`)
  if (style.length > 0) html = `<span style="${escapeHtml(style.join(';'))}">${html}</span>`

  if (marks.href !== null) {
    const title = marks.title === null ? '' : ` title="${escapeHtml(marks.title)}"`
    html = `<a href="${escapeHtml(marks.href)}"${title} rel="noopener noreferrer nofollow">${html}</a>`
  }
  return html
}

function renderInline(nodes: JSONContent[], depth: number): string {
  checkDepth(depth)
  let html = ''
  for (const node of nodes) {
    if (node.type === 'text') html += renderText(node)
    else if (node.type === 'hardBreak') html += '<br>'
    else html += renderInline(childrenOf(node), depth + 1) // an inline node we do not know: keep its text
  }
  return html
}

function alignStyle(node: JSONContent): string {
  const align = safeAlign(attrOf(node, 'textAlign'))
  return align === null ? '' : ` style="text-align:${align}"`
}

function renderBlocks(nodes: JSONContent[], depth: number): string {
  checkDepth(depth)
  return nodes
    .map((node) => renderBlock(node, depth))
    .filter((html) => html !== '')
    .join('\n')
}

function renderBlock(node: JSONContent, depth: number): string {
  checkDepth(depth)
  const content = childrenOf(node)

  switch (node.type) {
    case 'paragraph': {
      const inner = renderInline(content, depth + 1)
      return `<p${alignStyle(node)}>${inner === '' ? '<br>' : inner}</p>`
    }

    case 'heading': {
      const level = safeLevel(attrOf(node, 'level'))
      const inner = renderInline(content, depth + 1)
      return level === null ? `<p${alignStyle(node)}>${inner}</p>` : `<h${level}${alignStyle(node)}>${inner}</h${level}>`
    }

    case 'blockquote':
      return `<blockquote>\n${renderBlocks(content, depth + 1)}\n</blockquote>`

    case 'bulletList':
      return `<ul>\n${renderBlocks(content, depth + 1)}\n</ul>`

    case 'orderedList': {
      const start = safeStart(attrOf(node, 'start'))
      const type = safeListType(attrOf(node, 'type'))
      const attributes = `${start === null ? '' : ` start="${start}"`}${type === null ? '' : ` type="${type}"`}`
      return `<ol${attributes}>\n${renderBlocks(content, depth + 1)}\n</ol>`
    }

    case 'listItem':
      return `<li>${renderBlocks(content, depth + 1)}</li>`

    case 'codeBlock': {
      const language = safeLanguage(attrOf(node, 'language'))
      const code = escapeHtml(content.map(textOf).join(''))
      return `<pre><code${language === null ? '' : ` class="language-${escapeHtml(language)}"`}>${code}</code></pre>`
    }

    case 'horizontalRule':
      return '<hr>'

    default:
      // A block we do not know: keep what is inside it, never its name or attributes.
      return renderBlocks(content, depth + 1)
  }
}

/** The document's body as HTML, with no page around it. */
export function toHtmlFragment(input: unknown): string {
  return renderBlocks(childrenOf(asDocument(input)), 0)
}

// Plain, readable, and printable. System fonts only: the file must not fetch anything.
const STYLE = `
body { margin: 0; background: #fff; color: #111827; font: 16px/1.6 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: 46rem; margin: 0 auto; padding: 2.5rem 1.25rem 4rem; }
h1, h2, h3, h4, h5, h6 { line-height: 1.25; margin: 1.6em 0 0.5em; }
p { margin: 0.75em 0; white-space: pre-wrap; overflow-wrap: anywhere; }
h1, h2, h3, h4, h5, h6 { white-space: pre-wrap; overflow-wrap: anywhere; }
ul, ol { padding-left: 1.6em; margin: 0.75em 0; }
li > p { margin: 0.25em 0; }
blockquote { margin: 1em 0; padding: 0.1em 1em; border-left: 4px solid #cbd5e1; color: #334155; }
pre { background: #f1f5f9; border-radius: 6px; padding: 0.9em 1em; overflow-x: auto; }
code { font: 0.92em ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
:not(pre) > code { background: #f1f5f9; border-radius: 4px; padding: 0.1em 0.3em; }
hr { border: 0; border-top: 1px solid #cbd5e1; margin: 2em 0; }
a { color: #1d4ed8; }
@media print { main { max-width: none; padding: 0; } a { color: inherit; } }
`.trim()

/**
 * A complete, self-contained page. Its own Content-Security-Policy forbids scripts, network access
 * and frames outright (`default-src 'none'`), so the file stays inert even if something unexpected
 * got into it; the only thing allowed is the page's own inline style.
 */
export function toHtmlDocument(input: unknown, title: string): string {
  const body = toHtmlFragment(input)
  const heading = escapeHtml(title.trim() === '' ? 'Document' : title.trim())
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${heading}</title>
<style>
${STYLE}
</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>
`
}
