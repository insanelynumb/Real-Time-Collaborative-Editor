import type { Editor } from '@tiptap/core'
import { useEffect, useState } from 'react'

interface Position {
  top: number
  left: number
}

/** Keeps the button inside the editor's right edge. */
const BUBBLE_WIDTH_PX = 120
const GAP_PX = 6

/**
 * Where to float the button for what is selected right now, relative to the editor's frame, or `null`
 * when nothing is selected inside the document.
 *
 * It looks at the browser's own selection rather than only ProseMirror's: ProseMirror keeps the last
 * selection after you click away (into the comments panel, say), and a button hanging over text you are
 * no longer selecting would be wrong.
 */
function measure(editor: Editor): Position | null {
  if (editor.isDestroyed || editor.state.selection.empty) return null
  const { view } = editor
  const selection = view.dom.ownerDocument.getSelection()
  if (selection === null || selection.isCollapsed || !view.dom.contains(selection.anchorNode)) return null

  const frame = view.dom.closest('.editor')
  const frameBox = frame?.getBoundingClientRect()
  let corner = { bottom: 0, right: 0 }
  try {
    corner = view.coordsAtPos(editor.state.selection.to)
  } catch {
    // No layout (a test environment): the button still shows, at the frame's corner.
  }
  const top = corner.bottom - (frameBox?.top ?? 0) + GAP_PX
  const room = Math.max(0, (frameBox?.width ?? 0) - BUBBLE_WIDTH_PX)
  const left = Math.min(Math.max(0, corner.right - (frameBox?.left ?? 0)), room)
  return { top: Math.max(0, top), left }
}

const samePosition = (a: Position | null, b: Position | null) => a === b || (a !== null && b !== null && a.top === b.top && a.left === b.left)

/** Follows the selection. Re-measures on every change to the document or the selection, and when the window resizes. */
export function useSelectionPosition(editor: Editor | null, enabled: boolean): Position | null {
  const [position, setPosition] = useState<Position | null>(null)

  useEffect(() => {
    if (editor === null || !enabled) return
    const update = () => {
      const next = measure(editor)
      setPosition((current) => (samePosition(current, next) ? current : next))
    }
    editor.on('transaction', update)
    document.addEventListener('selectionchange', update)
    window.addEventListener('resize', update)
    return () => {
      editor.off('transaction', update)
      document.removeEventListener('selectionchange', update)
      window.removeEventListener('resize', update)
      setPosition(null)
    }
  }, [editor, enabled])

  return enabled ? position : null
}

/**
 * A small "Add comment" button next to the selected words. Pressing it must not take the selection away
 * (a mouse press on a button would move focus out of the document), so the press is cancelled and only
 * the click is used.
 */
export function SelectionBubble({ editor, enabled, onComment }: { editor: Editor | null; enabled: boolean; onComment: () => void }) {
  const position = useSelectionPosition(editor, enabled)
  if (position === null) return null
  return (
    <button
      type="button"
      className="selection-bubble"
      style={{ top: position.top, left: position.left }}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onComment}
    >
      Add comment
    </button>
  )
}
