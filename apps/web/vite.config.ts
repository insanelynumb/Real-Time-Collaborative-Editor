import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'
import { loadEnv } from 'vite'
import { defineConfig } from 'vitest/config'

// https://vite.dev/config/
export default defineConfig(({ mode, command }) => {
  // The repository's single .env. `loadEnv` with an empty prefix also reads variables that are NOT
  // VITE_-prefixed; they are only used here, in this Node-side config, never sent to the browser.
  const env = loadEnv(mode, '../..', '')
  const apiPort = env.API_PORT ?? '8010'

  return {
    plugins: [
      react(),
      // The SERVICE WORKER (src/main.tsx registers it). Its only job is to keep the app's own files
      // (index.html, the JavaScript and CSS bundles) in the browser, so the app can START with no
      // network, which a saved copy of the document alone cannot do. Built only for production: in
      // development, a worker that serves old files is a trap.
      //
      // What it must NOT do is as important:
      //  - It never caches or answers anything under /api: those are personal and live (every one is
      //    `Cache-Control: no-store`), and a stale answer would be a wrong answer. `runtimeCaching` is
      //    empty and /api is denied as a navigation fallback, so the worker is a pure pass-through there.
      //  - It does not touch the WebSocket (workers cannot intercept those).
      //  - It does not reload the page when a new version arrives (`injectRegister: false`: we register it
      //    ourselves). The new files are used from the next visit; an editor is not yanked from under someone typing.
      command === 'build' &&
        VitePWA({
          injectRegister: false,
          manifest: false, // this is not an installable app
          workbox: {
            globPatterns: ['**/*.{html,js,css}'],
            navigateFallback: '/index.html',
            navigateFallbackDenylist: [/^\/api\//],
            cleanupOutdatedCaches: true,
            runtimeCaching: [],
            // A new worker takes over at once instead of waiting for every tab to close, so a fixed
            // release reaches someone who keeps one tab open all week. It never reloads the page:
            // files already running keep running, and the new ones are used from the next visit.
            skipWaiting: true,
            clientsClaim: true,
          },
        }),
    ],
    // Vite only exposes variables prefixed VITE_ to the browser; everything else in that file
    // (secret key, database URL) stays server-side.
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
              { name: 'react', test: /node_modules[\\/](react|react-dom|react-router|scheduler|@tanstack)[\\/]/ },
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
      // The app calls the API at /api on its OWN origin (in production a reverse proxy does the same
      // routing). One origin means first-party cookies and no CORS configuration to get wrong.
      proxy: { '/api': { target: `http://localhost:${apiPort}` } },
    },
    test: {
      environment: 'jsdom',
      setupFiles: ['./src/test/setup.ts'],
      include: ['src/**/*.test.{ts,tsx}'],
    },
  }
})
