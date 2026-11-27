import { useState } from 'react'
import { Navigate } from 'react-router'

/**
 * Visiting `/` creates a brand-new document and redirects to its shareable link.
 * The id is generated ONCE per visit (state initialiser), so re-renders never create a second one.
 */
export function NewDocumentPage() {
  const [documentId] = useState(() => crypto.randomUUID())
  return <Navigate to={`/d/${documentId}`} replace />
}
