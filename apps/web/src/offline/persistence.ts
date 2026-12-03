import { IndexeddbPersistence } from 'y-indexeddb'
import type * as Y from 'yjs'

import { localDatabaseName, noteLocalCopy, WIPE_KEY } from './localStore.ts'

/**
 * A document's copy on this device, as a small state machine the UI can show.
 *
 *   opening      stored content is being loaded into the document
 *   active       loaded; every change is now saved on this device as well as sent to the server
 *   unavailable  the browser would not give us storage (private mode, blocked, corrupted, too slow).
 *                Editing carries on; changes just are not kept past this tab.
 *   erased       the copy was deleted from under us (the person signed out in another tab).
 *                Saving has stopped; the document in this tab is untouched.
 *
 * y-indexeddb reports none of this itself: if the database cannot be opened it just never says
 * "synced", and if it is deleted while open it throws on the next edit. This wrapper exists to turn
 * both into a state instead of a hang or a crash.
 */
export type LocalCopyState = 'opening' | 'active' | 'unavailable' | 'erased'

export interface LocalCopy {
  destroy(): Promise<void>
}

/** y-indexeddb's own promise for the open database; not in its public types, but it is what rejects when opening fails. */
interface WithOpenPromise {
  _db: Promise<IDBDatabase>
}

export function openLocalCopy({
  userId,
  documentId,
  ydoc,
  onState,
  openTimeoutMs = 4_000,
}: {
  userId: string
  documentId: string
  ydoc: Y.Doc
  onState: (state: LocalCopyState) => void
  /** How long to wait for the database before giving up on it. */
  openTimeoutMs?: number
}): LocalCopy {
  let decided = false // 'active' or 'unavailable' is reported at most once
  let destroyed = false
  const report = (state: LocalCopyState) => {
    if (destroyed) return
    if (state === 'active' || state === 'unavailable') {
      if (decided) return
      decided = true
    }
    onState(state)
  }

  if (typeof indexedDB === 'undefined') {
    queueMicrotask(() => report('unavailable'))
    return { destroy: () => Promise.resolve() }
  }

  // Recorded BEFORE the database exists, so an erase that races with opening still knows to look for it.
  noteLocalCopy(userId, documentId)

  let persistence: IndexeddbPersistence
  try {
    persistence = new IndexeddbPersistence(localDatabaseName(userId, documentId), ydoc)
  } catch {
    queueMicrotask(() => report('unavailable'))
    return { destroy: () => Promise.resolve() }
  }

  const stop = (): Promise<void> => {
    if (destroyed) return Promise.resolve()
    destroyed = true
    clearTimeout(timer)
    window.removeEventListener('storage', onStorage)
    return persistence.destroy().catch(() => undefined)
  }

  const giveUp = () => {
    if (decided || destroyed) return
    report('unavailable')
    void stop() // do not let it start saving later, after the UI has been told it is unavailable
  }

  const timer = setTimeout(giveUp, openTimeoutMs)
  // Opening can fail outright (blocked, quota, corrupted). Handling it also keeps it from surfacing as an unhandled rejection.
  ;(persistence as unknown as WithOpenPromise)._db.catch(giveUp)

  void persistence.whenSynced.then(() => {
    if (destroyed || decided) return
    clearTimeout(timer)
    // Another tab (or a sign out) deleting this database makes the browser close our connection. After that,
    // y-indexeddb would throw while saving the next edit, inside Yjs's update handler and so into the editor.
    // Dropping its handle makes it skip saving instead.
    persistence.db?.addEventListener('versionchange', () => {
      persistence.db = null
      report('erased')
    })
    report('active')
  })

  // A sign out in another tab announces itself through localStorage. Let go of the database at once,
  // so the erase is not left waiting for this tab.
  function onStorage(event: StorageEvent) {
    if (event.key === WIPE_KEY && event.newValue !== null) {
      report('erased')
      void stop()
    }
  }
  window.addEventListener('storage', onStorage)

  return { destroy: stop }
}
