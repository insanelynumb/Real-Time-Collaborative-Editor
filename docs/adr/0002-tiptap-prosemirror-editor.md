# 0002. Use Tiptap on ProseMirror as the editor, replacing Quill

- Status: Accepted
- Date: 2026-11-25

## Context

Quill stores a document as a flat list of "deltas". It can be synchronised, but it has no schema and no tree structure, which makes tables, nested lists, custom blocks, anchored comments and suggestion mode hard to build. The current client also reads and writes `innerHTML` directly.

## Decision

Use **Tiptap** (v3) built on **ProseMirror**. ProseMirror models a document as an immutable tree validated by a **schema**, which maps naturally onto Yjs's `Y.XmlFragment`. Tiptap assembles the ProseMirror schema and plugins from a list of extensions and provides React bindings. Collaboration uses `@tiptap/extension-collaboration` (document binding), `@tiptap/extension-collaboration-caret` (remote carets) and `@tiptap/y-tiptap` (the ProseMirror-to-Yjs binding).

## Alternatives considered

- **Stay on Quill.** Smallest change, but it caps what we can build (see Context).
- **Lexical, Slate, CodeMirror.** Capable, but Tiptap/ProseMirror has the most direct, widely used path to Yjs for rich text, and its schema model suits server-side conversion.
- **Raw ProseMirror.** Maximum control, but we would be hand-assembling what Tiptap already packages.

## Consequences

- **The schema is now part of the wire protocol.** Yjs data contains node and mark *names*. Every client, and the server when it converts content, must use the same extension list. It will live in one shared package so the two cannot drift.
- Schema changes are migrations: prefer **additive** changes over renames. By default a client that meets content its schema does not know *removes it, and that deletion syncs to everyone*. We will enable `enableContentCheck` and handle the `contentError` event instead.
- With Collaboration enabled, the editor's built-in undo/redo must be disabled (`StarterKit.configure({ undoRedo: false })`) so undo is per-user and CRDT-aware.
- Remote carets render with no default CSS, so we must supply it.
- Because only structured updates cross the wire, the raw-HTML injection path disappears.
