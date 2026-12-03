import { Route, Routes } from 'react-router'

import { RequireAccount } from './auth/RequireAccount.tsx'
import { DashboardPage } from './pages/DashboardPage.tsx'
import { DocumentPage } from './pages/DocumentPage.tsx'
import { NotFoundPage } from './pages/ErrorPages.tsx'
import { LoginPage } from './pages/LoginPage.tsx'
import { RegisterPage } from './pages/RegisterPage.tsx'

export default function App() {
  return (
    <Routes>
      <Route
        path="/"
        element={
          <RequireAccount>
            <DashboardPage />
          </RequireAccount>
        }
      />
      <Route path="/login" element={<LoginPage />} />
      <Route path="/register" element={<RegisterPage />} />
      {/* Not behind RequireAccount: a document shared by link opens without an account. The page
          itself asks the API, and shows "sign in" only if this particular document needs it. */}
      <Route path="/d/:documentId" element={<DocumentPage />} />
      <Route path="*" element={<NotFoundPage />} />
    </Routes>
  )
}
