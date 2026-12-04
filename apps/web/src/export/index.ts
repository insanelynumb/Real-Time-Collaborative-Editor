import { exportFilename } from './filename.ts'
import { toHtmlDocument } from './html.ts'
import { toMarkdown } from './markdown.ts'
import { toPlainText } from './text.ts'

export { ExportError, SUPPORTED_MARKS, SUPPORTED_NODES } from './safe.ts'

/**
 * EXPORT (ADR 0013). Everything here runs in the browser, on the document the person is looking at
 * (the live one, or a past version they are previewing). Nothing is sent to a server, so there is
 * no new endpoint to secure and no copy of the document anywhere but where the person put it.
 *
 * PDF is deliberately not here: it is the browser's own print dialog ("Save as PDF"), which lays the
 * page out far better than a hand-made PDF writer would, with no dependency (see ExportMenu).
 */

export type ExportFormat = 'html' | 'markdown' | 'text'

export interface ExportFormatInfo {
  id: ExportFormat
  label: string
  extension: string
  mime: string
  hint: string
}

export const EXPORT_FORMATS: readonly ExportFormatInfo[] = [
  {
    id: 'html',
    label: 'Web page (.html)',
    extension: 'html',
    mime: 'text/html',
    hint: 'Keeps all formatting. Opens in any browser.',
  },
  {
    id: 'markdown',
    label: 'Markdown (.md)',
    extension: 'md',
    mime: 'text/markdown',
    hint: 'For developers and note apps.',
  },
  {
    id: 'text',
    label: 'Plain text (.txt)',
    extension: 'txt',
    mime: 'text/plain',
    hint: 'Just the words, no formatting.',
  },
]

export interface ExportedFile {
  filename: string
  mime: string
  content: string
}

export function exportDocument(format: ExportFormat, doc: unknown, title: string): ExportedFile {
  const info = EXPORT_FORMATS.find((candidate) => candidate.id === format)
  if (info === undefined) throw new Error(`unknown export format: ${String(format)}`)

  const content =
    format === 'html' ? toHtmlDocument(doc, title) : format === 'markdown' ? toMarkdown(doc) : toPlainText(doc)
  return { filename: exportFilename(title, info.extension), mime: info.mime, content }
}

/** Hand a file to the browser's download mechanism. */
export function downloadFile(file: ExportedFile): void {
  const url = URL.createObjectURL(new Blob([file.content], { type: `${file.mime};charset=utf-8` }))
  const link = document.createElement('a')
  link.href = url
  link.download = file.filename
  link.rel = 'noopener'
  link.hidden = true
  document.body.append(link)
  link.click()
  link.remove()
  // Revoked later, not at once: some browsers start the download after the click returns.
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
