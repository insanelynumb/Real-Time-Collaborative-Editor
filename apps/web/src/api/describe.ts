import { ApiError } from './client.ts'

/** A sentence for a person, for any error a request might throw. */
export function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'rate_limited' && error.retryAfterSeconds !== undefined) {
      const wait = error.retryAfterSeconds
      const text = wait >= 90 ? `${Math.ceil(wait / 60)} minutes` : `${wait} second${wait === 1 ? '' : 's'}`
      return `Too many attempts. Please wait about ${text} and try again.`
    }
    return error.message
  }
  return 'Something went wrong. Please try again.'
}

/** The messages the server attached to one form field, or an empty list. */
export function fieldErrors(error: unknown, field: string): string[] {
  return error instanceof ApiError ? (error.fields[field] ?? []) : []
}
