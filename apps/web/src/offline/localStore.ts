import { documentSchema, userSchema, type DocumentSummary, type User } from '../api/schemas.ts'

/**
 * WHAT THE BROWSER KEEPS ON THIS DEVICE, and when it is erased. (ADR 0011.)
 *
 * To let someone keep working without a connection, the browser stores, for each document they
 * have opened while signed in:
 *   - the document itself, as an IndexedDB database per document (written by y-indexeddb);
 *   - a small record of its title and the person's role, so the page can open without asking the API;
 *   - who is signed in, so the app knows whose copies these are.
 *
 * All of it is namespaced by account id, because two people can use one browser. When it is erased:
 *   - "Sign out" erases everything: whoever signs out is saying "I am leaving this computer".
 *   - Losing access to one document erases that document's copy.
 *   - Signing in as a DIFFERENT person erases the previous person's copies.
 *   - An expired session or a closed browser erases NOTHING: wiping then would destroy a returning
 *     person's unsynced offline edits, which is worse than leaving data in a browser profile they own.
 *
 * Deleting an IndexedDB database waits while any tab still has it open, and a request that is still
 * waiting when the browser quits is lost. So an erase first writes a durable flag (localStorage is
 * synchronous), and the app finishes any flagged erase when it next starts.
 *
 * Ids here are UUIDs (no colons), which is what lets a key be split back into its parts.
 */

const PREFIX = 'collab:v1'
const ME_KEY = `${PREFIX}:me`
const INDEX_KEY = `${PREFIX}:index`
/** Set while an erase is under way (or was interrupted). Other tabs watch it and let go of their databases. */
export const WIPE_KEY = `${PREFIX}:wipe`
const META_PREFIX = `${PREFIX}:doc-meta:`
const DB_PREFIX = `${PREFIX}:doc:`

export const localDatabaseName = (userId: string, documentId: string): string => `${DB_PREFIX}${userId}:${documentId}`
const metaKey = (userId: string, documentId: string): string => `${META_PREFIX}${userId}:${documentId}`

// ---- localStorage, which may be missing, full, or blocked ------------------------------------

function storage(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null // merely touching it can throw (cookies blocked)
  }
}

function read(key: string): string | null {
  try {
    return storage()?.getItem(key) ?? null
  } catch {
    return null
  }
}

/** False if it could not be stored (full, blocked): the app still works, it just cannot cache. */
function write(key: string, value: string): boolean {
  try {
    const store = storage()
    if (store === null) return false
    store.setItem(key, value)
    return true
  } catch {
    return false
  }
}

function remove(key: string): void {
  try {
    storage()?.removeItem(key)
  } catch {
    /* nothing useful to do */
  }
}

function readJson<T>(key: string, parse: (value: unknown) => T | null): T | null {
  const raw = read(key)
  if (raw === null) return null
  try {
    return parse(JSON.parse(raw))
  } catch {
    return null // damaged or hand-edited: treat as absent
  }
}

function localStorageKeys(): string[] {
  try {
    const store = storage()
    if (store === null) return []
    const keys: string[] = []
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index)
      if (key !== null) keys.push(key)
    }
    return keys
  } catch {
    return []
  }
}

// ---- who is signed in --------------------------------------------------------------------------

/** Remember who is signed in, so the app can open offline as that person. Everything is namespaced by this id. */
export function cacheMe(user: User): void {
  write(ME_KEY, JSON.stringify(user))
}

export function readCachedMe(): User | null {
  return readJson(ME_KEY, (value) => {
    const parsed = userSchema.safeParse(value)
    return parsed.success ? parsed.data : null
  })
}

/** The server said nobody is signed in, so the remembered identity is no longer true. (The saved copies stay: see the top of this file.) */
export function clearCachedMe(): void {
  remove(ME_KEY)
}

// ---- which copies exist ------------------------------------------------------------------------

interface IndexEntry {
  userId: string
  documentId: string
}

function isIndexEntry(value: unknown): value is IndexEntry {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as Partial<IndexEntry>
  return typeof entry.userId === 'string' && typeof entry.documentId === 'string'
}

function readIndex(): IndexEntry[] {
  return readJson(INDEX_KEY, (value) => (Array.isArray(value) ? value.filter(isIndexEntry) : null)) ?? []
}

function writeIndex(entries: IndexEntry[]): void {
  write(INDEX_KEY, JSON.stringify(entries))
}

function addToIndex(userId: string, documentId: string): void {
  const index = readIndex()
  if (index.some((entry) => entry.userId === userId && entry.documentId === documentId)) return
  writeIndex([...index, { userId, documentId }])
}

/** Note that a local copy of this document exists (or is about to), so a later erase knows to look for it. */
export function noteLocalCopy(userId: string, documentId: string): void {
  addToIndex(userId, documentId)
}

// ---- the document's title and role ------------------------------------------------------------

export function cacheDocument(userId: string, document: DocumentSummary): void {
  if (write(metaKey(userId, document.id), JSON.stringify(document))) addToIndex(userId, document.id)
}

export function readCachedDocument(userId: string, documentId: string): DocumentSummary | null {
  return readJson(metaKey(userId, documentId), (value) => {
    const parsed = documentSchema.safeParse(value)
    // The record only ever opens the page offline, and it must be the record for THIS document.
    return parsed.success && parsed.data.id === documentId ? parsed.data : null
  })
}

/** The documents this person can open without a connection, most recently changed first. */
export function listCachedDocuments(userId: string): DocumentSummary[] {
  return readIndex()
    .filter((entry) => entry.userId === userId)
    .map((entry) => readCachedDocument(userId, entry.documentId))
    .filter((document) => document !== null)
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
}

// ---- erasing -------------------------------------------------------------------------------------

/** Resolves when the database is gone. May wait for other tabs to let go of it; never rejects. */
function deleteDatabase(name: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      const request = indexedDB.deleteDatabase(name)
      request.onsuccess = () => resolve()
      request.onerror = () => resolve()
      // `onblocked` means another connection is still open: the request stays queued and completes
      // when it closes, so there is nothing to do but wait.
    } catch {
      resolve()
    }
  })
}

/** Every local database this app made: the ones the index knows about, plus whatever the browser lists. */
async function allDatabaseNames(): Promise<string[]> {
  const names = new Set(readIndex().map((entry) => localDatabaseName(entry.userId, entry.documentId)))
  try {
    for (const database of (await indexedDB.databases?.()) ?? []) {
      if (database.name?.startsWith(DB_PREFIX)) names.add(database.name)
    }
  } catch {
    /* databases() is not available everywhere; the index is the fallback */
  }
  return [...names]
}

function forgetMetadata(shouldForget: (userId: string, documentId: string) => boolean): void {
  for (const key of localStorageKeys()) {
    if (!key.startsWith(META_PREFIX)) continue
    const [userId = '', documentId = ''] = key.slice(META_PREFIX.length).split(':')
    if (shouldForget(userId, documentId)) remove(key)
  }
}

/** Erase one document's local copy and its cached title and role. Used when access to it is lost. */
export async function forgetDocument(userId: string, documentId: string): Promise<void> {
  forgetMetadata((owner, document) => owner === userId && document === documentId)
  writeIndex(readIndex().filter((entry) => !(entry.userId === userId && entry.documentId === documentId)))
  await deleteDatabase(localDatabaseName(userId, documentId))
}

/** Erase everything, for everybody. Used on sign out. See the note at the top of this file. */
export async function wipeAllLocalData(): Promise<void> {
  write(WIPE_KEY, String(Date.now()))
  await finishWipe()
}

/** If an erase was interrupted (the browser closed while a database was still open), complete it. */
export async function finishPendingWipe(): Promise<void> {
  if (read(WIPE_KEY) !== null) await finishWipe()
}

async function finishWipe(): Promise<void> {
  remove(ME_KEY)
  forgetMetadata(() => true)
  await Promise.all((await allDatabaseNames()).map(deleteDatabase))
  remove(INDEX_KEY)
  remove(WIPE_KEY)
}

/** After signing in as `userId`, erase whatever a different person left on this device. */
export async function purgeOtherUsers(userId: string): Promise<void> {
  const ownPrefix = `${DB_PREFIX}${userId}:`
  const names = (await allDatabaseNames()).filter((name) => !name.startsWith(ownPrefix))
  forgetMetadata((owner) => owner !== userId)
  writeIndex(readIndex().filter((entry) => entry.userId === userId))
  await Promise.all(names.map(deleteDatabase))
}
