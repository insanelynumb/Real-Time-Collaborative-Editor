import { QueryClientProvider } from '@tanstack/react-query'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'

import App from './App.tsx'
import { createQueryClient } from './api/queryClient.ts'
import { finishPendingWipe } from './offline/localStore.ts'
import './index.css'

const root = document.getElementById('root')
if (!root) throw new Error('Missing #root element in index.html')

// If the last sign out was interrupted (the browser closed while a saved copy was still being
// deleted), finish erasing it now, before anything can open it.
void finishPendingWipe()

// Keep the app's own files in the browser so it can start with no network (see vite.config.ts for
// what the worker does and, just as important, what it never touches). Production builds only: in
// development the worker is not built, and one serving stale files would be a trap.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((error: unknown) => {
      // Not fatal: the app simply will not start offline. Say why, for whoever is debugging.
      console.warn('The offline service worker could not be registered.', error)
    })
  })
}

const queryClient = createQueryClient()

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
)
