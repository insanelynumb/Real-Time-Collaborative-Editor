import { Route, Routes } from 'react-router'

import { DocumentPage } from './pages/DocumentPage.tsx'
import { NotFoundPage } from './pages/ErrorPages.tsx'
import { NewDocumentPage } from './pages/NewDocumentPage.tsx'

export default function App() {
  return (
    <Routes>
      <Route path="/" element={<NewDocumentPage />} />
      <Route path="/d/:documentId" element={<DocumentPage />} />
      <Route path="*" element={<NotFoundPage />} />
    </Routes>
  )
}
