import { createEditorExtensions } from '@collab/editor-schema'
import type { HocuspocusProvider } from '@hocuspocus/provider'
import Collaboration from '@tiptap/extension-collaboration'
import { EditorContent, useEditor } from '@tiptap/react'
import { useState } from 'react'
import type * as Y from 'yjs'

import { Toolbar } from './Toolbar.tsx'

/**
 * The editor. It is mounted only AFTER the first sync, so it never sees a half-loaded
 * document, and receives an already-synced Yjs document: it never creates content itself
 * (the server seeds new documents).
 */
export function CollabEditor({ ydoc }: { ydoc: Y.Doc; provider: HocuspocusProvider }) {
  const [contentError, setContentError] = useState<string | null>(null)

  const editor = useEditor(
    {
      extensions: [...createEditorExtensions(), Collaboration.configure({ document: ydoc })],
      // Undo/redo come from the Collaboration extension: per-user and CRDT-aware.

      // If the document contains something this version of the app does not understand
      // (for example a node type added by a NEWER version), do NOT strip it: stripping is
      // synced to everyone and would destroy their content. Detach from the shared
      // document (so nothing is synced back) and stop editing instead.
      enableContentCheck: true,
      onContentError: ({ editor: failed, error, disableCollaboration }) => {
        disableCollaboration()
        failed.setEditable(false)
        setContentError(error.message)
      },
      editorProps: {
        attributes: {
          'aria-label': 'Document',
          'aria-multiline': 'true',
          class: 'document',
        },
      },
    },
    [ydoc],
  )

  return (
    <div className="editor">
      {contentError !== null && (
        <p className="banner banner-error" role="alert">
          This document contains content this version of the app cannot display, so editing is paused to
          protect it. Reload the page to get the latest version.
        </p>
      )}
      <Toolbar editor={editor} />
      <EditorContent editor={editor} />
    </div>
  )
}
