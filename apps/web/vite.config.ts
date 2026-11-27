import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  // Read the repository's single .env. Vite only exposes variables prefixed VITE_ to the browser;
  // everything else in that file (secret key, database URL) stays server-side.
  envDir: '../..',
  build: {
    // The editor chunk (ProseMirror + Tiptap + Yjs) is ~550 kB by nature and cannot be split
    // further: nothing renders without all of it. The limit sits just above it, so the warning
    // still fires if the bundle grows unexpectedly.
    chunkSizeWarningLimit: 650,
    rolldownOptions: {
      output: {
        // Third-party code changes far less often than ours. Keeping it in separate, stable
        // chunks means a release that only touches app code does not invalidate the browser's
        // cached copy of the (large) editor stack.
        codeSplitting: {
          groups: [
            { name: 'react', test: /node_modules[\\/](react|react-dom|react-router|scheduler)[\\/]/ },
            {
              name: 'editor',
              test: /node_modules[\\/](@tiptap|@hocuspocus|prosemirror-[a-z-]+|yjs|lib0|y-protocols|y-prosemirror|orderedmap|rope-sequence|w3c-keyname|linkifyjs|crelt|markdown-it|entities|mdurl|uc\.micro|linkify-it|punycode\.js|fast-equals|use-sync-external-store)[\\/]/,
            },
          ],
        },
      },
    },
  },
  server: {
    port: 5173,
    strictPort: true, // fail loudly if the port is taken instead of silently moving to another one
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
  },
})
