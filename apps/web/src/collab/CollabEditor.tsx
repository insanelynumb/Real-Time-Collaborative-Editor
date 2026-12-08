import { createEditorExtensions } from '@collab/editor-schema'
import type { HocuspocusProvider } from '@hocuspocus/provider'
import type { Editor } from '@tiptap/core'
import Collaboration from '@tiptap/extension-collaboration'
import CollaborationCaret from '@tiptap/extension-collaboration-caret'
import { EditorContent, useEditor } from '@tiptap/react'
import { useEffect, useState, type ReactNode } from 'react'
import type * as Y from 'yjs'

import { CommentHighlights, type CommentHighlightsOptions } from '../comments/highlights.ts'
import { NEUTRAL_COLOR } from './presence.ts'
import { Toolbar } from './Toolbar.tsx'

/**
 * The editor. It is mounted only AFTER the first sync, so it never sees a half-loaded
 * document, and receives an already-synced Yjs document: it never creates content itself
 * (the server seeds new documents).
 *
 * `readOnly` is what the SERVER granted. Hiding the toolbar and making the text non-editable is
 * a courtesy so people are not offered things that cannot work; the server drops a read-only
 * connection's changes regardless, so a modified client gains nothing.
 *
 * `provider` lets the editor draw other people's cursors and selections. It publishes this person's
 * cursor too, but the NAME and COLOUR others see are decided by the server, whatever this says.
 *
 * The comment highlights are always installed. With nothing to paint they cost nothing, and installing
 * them unconditionally means the editor is not rebuilt (and nobody's place lost) when someone's access to
 * comments changes mid-session. What they paint, and what a click on one does, is the page's business.
 */
export function CollabEditor({
  ydoc,
  provider,
  userName,
  readOnly,
  onEditor,
  commentCallbacks,
  children,
}: {
  ydoc: Y.Doc
  provider: HocuspocusProvider | null
  userName: string
  readOnly: boolean
  /** Told which editor is showing (and `null` when it goes away), so the page can export what is on screen. */
  onEditor?: (editor: Editor | null) => void
  /**
   * Told when a comment highlight is clicked, and where each thread's words were found. It must be STABLE
   * (the same object every render): the editor is built once and holds it, and a different object builds a
   * new editor. If nothing is ever highlighted, the callbacks are simply never called.
   */
  commentCallbacks?: CommentHighlightsOptions
  /** Drawn inside the editor's frame, over the text (the "Add comment" button). */
  children?: ReactNode
}) {
  const [contentError, setContentError] = useState<string | null>(null)
  const editable = !readOnly && contentError === null

  const editor = useEditor(
    {
      extensions: [
        ...createEditorExtensions(),
        Collaboration.configure({ document: ydoc }),
        // The caret plugin binds to the provider's awareness when it is created, so a new provider
        // (after "Try again") needs a new editor; the dependency list below does that.
        ...(provider ? [CollaborationCaret.configure({ provider, user: { name: userName, color: NEUTRAL_COLOR } })] : []),
        CommentHighlights.configure(commentCallbacks),
      ],
      // Tiptap normally injects a <style> element into <head> at runtime. Our Content-Security-Policy
      // (rightly) refuses inline <style> elements, so that would be blocked and the editor would
      // lose rules it depends on (such as `white-space: pre-wrap`). The same rules live in
      // index.css instead, where the policy allows them.
      injectCSS: false,
      // Undo/redo come from the Collaboration extension: per-user and CRDT-aware.
      editable,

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
    [ydoc, provider, commentCallbacks],
  )

  // The server can change a connection's access mid-session (the owner changes a role and the
  // client reconnects with the new one), so editability follows the prop, not just its first value.
  useEffect(() => {
    editor?.setEditable(editable)
  }, [editor, editable])

  useEffect(() => {
    onEditor?.(editor)
    return () => onEditor?.(null)
  }, [editor, onEditor])

  return (
    <div className="editor">
      {contentError !== null && (
        <p className="banner banner-error" role="alert">
          This document contains content this version of the app cannot display, so editing is paused to
          protect it. Reload the page to get the latest version.
        </p>
      )}
      {readOnly && (
        <p className="banner banner-info" role="status">
          You can read this document but not edit it.
        </p>
      )}
      {editable && <Toolbar editor={editor} />}
      <EditorContent editor={editor} />
      {children}
    </div>
  )
}
