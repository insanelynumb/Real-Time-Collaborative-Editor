import { QueryClient } from '@tanstack/react-query'

import { ApiError } from './client.ts'

/**
 * Do not retry a request the server understood and refused (401, 403, 404, 422, 429...): asking
 * again gives the same answer. Retry only when the failure might be temporary (the network, a 5xx).
 */
export function shouldRetry(failureCount: number, error: unknown): boolean {
  if (error instanceof ApiError && error.status !== 0 && error.status < 500) return false
  return failureCount < 2
}

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: shouldRetry, refetchOnWindowFocus: false },
    },
  })
}
