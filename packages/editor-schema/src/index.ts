import type { JSONContent } from '@tiptap/core'

export { isDocumentId } from './document-id.js'
export { createEditorExtensions } from './extensions.js'

// Type-only re-exports with a purpose: they make TypeScript load these packages' declarations in
// EVERY consumer of this package. Those declarations add commands such as toggleBold(),
// setHeading() and setColor() to Tiptap's typed command chain. Without them a consumer that
// only imports this package would see none of those commands.
export type { StarterKitOptions } from '@tiptap/starter-kit'
export type { TextAlignOptions } from '@tiptap/extension-text-align'
export type { TextStyleOptions } from '@tiptap/extension-text-style'

/**
 * Name of the Yjs shared type that holds the document (a `Y.XmlFragment`).
 * It is the Tiptap Collaboration default; client and server must agree on it.
 */
export const COLLAB_FIELD = 'default'

/**
 * The content of a brand-new document: a single empty paragraph. The server seeds
 * every new document with this exact structure, so clients never have to create it
 * themselves (concurrent first-time clients would each add one and duplicate it).
 *
 * A function, not a constant, so nobody can mutate a shared object by accident.
 */
export function createEmptyDoc(): JSONContent {
  return { type: 'doc', content: [{ type: 'paragraph' }] }
}
