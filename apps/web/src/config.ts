/**
 * WebSocket URL of the sync service. Set VITE_SYNC_URL (in the repository's .env for local
 * development, or as a build argument for the container image). Vite inlines it at build
 * time, so it is public by definition: never put a secret in a VITE_ variable.
 */
export const SYNC_URL: string = import.meta.env.VITE_SYNC_URL ?? 'ws://localhost:1234'
