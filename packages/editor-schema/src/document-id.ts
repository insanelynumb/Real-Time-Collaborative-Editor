/**
 * Document ids are lowercase canonical UUIDs (versions 1-8, RFC 4122 variant).
 *
 * LOWERCASE matters: Postgres normalises a `uuid` column to lowercase, so `ABC…` and
 * `abc…` would be the same database row but two different in-memory documents on the
 * server (Hocuspocus keys documents by the exact name string), silently splitting one
 * document into two. Requiring the canonical form makes that impossible.
 *
 * This lives in the shared package because the browser and the server must agree on it.
 */
const DOCUMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export function isDocumentId(value: string): boolean {
  return DOCUMENT_ID.test(value)
}
