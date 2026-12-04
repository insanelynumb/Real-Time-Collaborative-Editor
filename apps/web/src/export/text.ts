import type { JSONContent } from '@tiptap/core'

import { prefixLines } from './lines.ts'
import { asDocument, attrOf, checkDepth, childrenOf, safeStart, textOf } from './safe.ts'

/**
 * The document as plain text: what you would type in a text editor. No formatting survives (that is
 * the point of the format), but the structure does: paragraphs are separated by a blank line, lists
 * keep their bullets and numbers and indentation, quotes keep their `>`, code keeps its lines.
 */

function inline(nodes: JSONContent[], depth: number): string {
  checkDepth(depth)
  let text = ''
  for (const node of nodes) {
    if (node.type === 'text') text += textOf(node)
    else if (node.type === 'hardBreak') text += '\n'
    else text += inline(childrenOf(node), depth + 1)
  }
  return text
}

function blocks(nodes: JSONContent[], depth: number, separator: string): string {
  checkDepth(depth)
  return nodes
    .map((node) => block(node, depth))
    .filter((text) => text !== '')
    .join(separator)
}

function list(node: JSONContent, ordered: boolean, depth: number): string {
  const start = ordered ? (safeStart(attrOf(node, 'start')) ?? 1) : 0
  return childrenOf(node)
    .map((item, index) => {
      const marker = ordered ? `${start + index}. ` : '- '
      return prefixLines(blocks(childrenOf(item), depth + 1, '\n'), marker, ' '.repeat(marker.length))
    })
    .join('\n')
}

function block(node: JSONContent, depth: number): string {
  checkDepth(depth)
  const content = childrenOf(node)
  switch (node.type) {
    case 'paragraph':
    case 'heading':
      return inline(content, depth + 1)
    case 'blockquote':
      return prefixLines(blocks(content, depth + 1, '\n\n'), '> ', '> ')
    case 'bulletList':
      return list(node, false, depth + 1)
    case 'orderedList':
      return list(node, true, depth + 1)
    case 'codeBlock':
      return content.map(textOf).join('')
    case 'horizontalRule':
      return '-----'
    default:
      return blocks(content, depth + 1, '\n\n')
  }
}

export function toPlainText(input: unknown): string {
  const text = blocks(childrenOf(asDocument(input)), 0, '\n\n')
  return text === '' ? '' : `${text}\n`
}
