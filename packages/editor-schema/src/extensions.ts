import type { Extensions } from '@tiptap/core'
import TextAlign from '@tiptap/extension-text-align'
import { BackgroundColor, Color, TextStyle } from '@tiptap/extension-text-style'
import StarterKit from '@tiptap/starter-kit'

/**
 * THE editor schema.
 *
 * Yjs documents store node and mark NAMES from this list, so the web client and the
 * sync service must always build their editor from exactly the same extensions. That
 * is why this lives in one shared package. Treat any change here as a data-format
 * change: prefer additive changes, never rename, and update the contract test.
 *
 * A fresh array is returned on every call so callers can safely extend it (for example
 * by appending the Collaboration extension) without affecting anyone else.
 */
export function createEditorExtensions(): Extensions {
  return [
    StarterKit.configure({
      // The Collaboration extension brings its own per-user, CRDT-aware undo/redo.
      undoRedo: false,
      // This plugin appends an empty paragraph after certain blocks. With many
      // concurrent clients each could append one, producing duplicate paragraphs.
      trailingNode: false,
      heading: { levels: [1, 2, 3, 4, 5, 6] },
    }),
    TextStyle,
    Color,
    BackgroundColor,
    TextAlign.configure({ types: ['heading', 'paragraph'] }),
  ]
}
