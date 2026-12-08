import type { Role } from '../api/schemas.ts'

/**
 * Does this person get the comments? They need an account (the API refuses visitors who only have a
 * link) and a role of commenter or above (viewers never see the discussion). The server enforces both;
 * this only decides whether to offer the feature, so nobody is shown buttons that can only fail.
 */
export function canUseComments(role: Role | null, signedIn: boolean): boolean {
  return signedIn && role !== null && role !== 'viewer'
}
