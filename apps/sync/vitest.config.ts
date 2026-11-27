import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    globalSetup: ['./test/global-setup.ts'],
    // Real sockets and a real database: allow more than the 5s default.
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
})
