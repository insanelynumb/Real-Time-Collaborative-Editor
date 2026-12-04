import type { JSONContent } from '@tiptap/core'
import { useEffect, useId, useRef, useState } from 'react'

import { downloadFile, EXPORT_FORMATS, ExportError, exportDocument, type ExportFormat } from './index.ts'

/**
 * "Export" for the document being shown: the live one, or a past version being previewed. It offers the
 * three file formats and PDF. PDF is the browser's own print dialog ("Save as PDF"): the page has a
 * print stylesheet that leaves only the document, and the browser lays it out far better than a
 * hand-made PDF writer would, with nothing extra to ship.
 *
 * A disclosure button (a button that shows a list of buttons), not an ARIA menu: every choice is an
 * ordinary focusable button, so keyboard and screen-reader use needs no special handling.
 */
export function ExportMenu({
  getContent,
  title,
  disabled = false,
}: {
  /** The document as ProseMirror JSON, read at the moment a format is chosen. `null`: nothing to export yet. */
  getContent: () => JSONContent | null
  /** Used for the file's name and the page's title. */
  title: string
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const root = useRef<HTMLDivElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const listId = useId()

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      if (root.current && event.target instanceof Node && !root.current.contains(event.target)) setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpen(false)
      toggle.current?.focus()
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  useEffect(() => {
    if (message?.tone !== 'ok') return
    const timer = setTimeout(() => setMessage(null), 4_000)
    return () => clearTimeout(timer)
  }, [message])

  const exportAs = (format: ExportFormat) => {
    setOpen(false)
    const content = getContent()
    if (content === null) {
      setMessage({ tone: 'error', text: 'There is nothing to export yet.' })
      return
    }
    try {
      const file = exportDocument(format, content, title)
      downloadFile(file)
      setMessage({ tone: 'ok', text: `Downloaded ${file.filename}` })
    } catch (error) {
      setMessage({
        tone: 'error',
        text: error instanceof ExportError ? error.message : 'Could not export this document.',
      })
    }
  }

  const print = () => {
    setOpen(false)
    window.print()
  }

  return (
    <div className="export-menu" ref={root}>
      <button
        type="button"
        className="button"
        ref={toggle}
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        disabled={disabled}
        onClick={() => setOpen((current) => !current)}
      >
        Export
      </button>
      {open && (
        <ul className="export-list" id={listId}>
          {EXPORT_FORMATS.map((format) => (
            <li key={format.id}>
              <button type="button" className="export-choice" onClick={() => exportAs(format.id)}>
                <span>{format.label}</span>
                <span className="hint">{format.hint}</span>
              </button>
            </li>
          ))}
          <li>
            <button type="button" className="export-choice" onClick={print}>
              <span>PDF (print)</span>
              <span className="hint">Opens the print dialog. Choose “Save as PDF”.</span>
            </button>
          </li>
        </ul>
      )}
      {message !== null && (
        <span className={message.tone === 'error' ? 'form-error' : 'copy-feedback'} role={message.tone === 'error' ? 'alert' : 'status'}>
          {message.text}
        </span>
      )}
    </div>
  )
}
