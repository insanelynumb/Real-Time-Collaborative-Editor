# 0011. Working offline: a copy on the device, when it is erased, and the service worker

- Status: Accepted
- Date: 2026-12-03

## Context

Until now, edits made while disconnected lived only in the open browser tab, and the app could not even start without the network. Two different things are needed to fix that, and they are easy to confuse:

1. **The document's data** must survive a closed tab and be usable without the API. (A copy in the browser: IndexedDB, via `y-indexeddb`.)
2. **The app itself** must be able to start with no network. (Its own files kept by a **service worker**. A saved document alone cannot do this: after a browser restart there is nothing to run it.)

Keeping a document on a device is also a **privacy decision**: whatever is stored is readable by anyone who can use that browser profile, so it must be removed when its owner leaves.

Facts verified while building (several by experiment, not documentation):

- `y-indexeddb` first **writes the document's current state** into storage, then loads what was saved. If opening the database fails (blocked, private mode, corrupted) it reports **nothing**: its "synced" promise never resolves, and an unhandled rejection is logged from inside its constructor. A write that exceeds the quota also fails silently.
- Its connection **closes itself** when the database is deleted (`lib0` sets `onversionchange = db.close()`), so deletion is not blocked by it. But the next edit in that still-open tab then makes `y-indexeddb` write to a closed database, **inside Yjs's update handler**, which throws into the editor. Something must stop it writing first.
- A provider counts a change as "unsynced" until the server answers *applied*. For a read-only connection the server answers *not applied*, so the count never returns to zero. Measured against a real server: edits restored from the device reach the server and the count returns to 0 for an **editor**; for a **viewer** (someone demoted while offline) they are refused and the count stays above 0. That difference is what the page uses to warn the second case.
- Deleting an IndexedDB database waits while any connection is still open, and a delete still waiting when the browser quits is lost.
- The `vite-plugin-pwa` client's "auto update" **reloads the page** when a new worker activates, which is unacceptable in an editor.

## Decision

### What is stored, and for whom

For a **signed-in** person only (a link visitor has no account to erase it with):

- **The document**: one IndexedDB database per (account, document), `collab:v1:doc:<userId>:<documentId>`, written by `y-indexeddb` from the same `Y.Doc` the provider syncs. Everything from the server is saved; everything saved (including offline edits) is sent when the provider next connects, and merges like any other change.
- **A record** of its title, role and link setting, validated on read, so the page can open without the API.
- **Who is signed in**, so the app knows whose copies these are.

Everything is namespaced by account id: two people can use one browser.

### When the editor may show

Normally after the first sync. It also may when a saved copy **already contains the document**, so a document used before opens at once and with no connection. An *empty* copy does not count: new documents are seeded by the server, and an editor that mounted first would create its own first paragraph and end up with two.

### When it is erased

| Event | What is erased |
|---|---|
| **Sign out** | everything, for everybody. Done **before** the server is asked, so a dead network cannot leave someone's documents on a shared computer. Bounded: sign out waits at most 1.5 s for the deletes. |
| **Access to one document is lost** (a definite 403/404, or the sync service refuses the ticket for good) | that document's copy and record |
| **Signing in as a different person** | what the previous person left |
| **A session that merely expires, or a closed browser** | **nothing.** Wiping then would destroy a returning person's unsynced offline edits, which is worse than leaving data in a profile they already own. |

Because a delete can be blocked or lost, an erase first sets a **durable `wipe` flag** (localStorage is synchronous); other tabs watch it and let go of their databases at once, and the app **finishes any flagged erase when it next starts**. Erase also finds databases that are not in its index, using `indexedDB.databases()` where available.

Signing out offline asks first, because changes typed since the connection dropped would be erased with the copy.

### The saved copy never overrides a definite answer

The app falls back to saved data **only when the server could not be reached**: a failed request, or a 500/502/503/504 (the web server's proxy answers 502 when the API container is down). A 401, 403 or 404 is the server speaking and is never replaced by the saved copy. Offline, the role in the saved record is only a hint: the server still decides, at the next connection.

### Failure of the device's storage is a state, not a hang

`openLocalCopy` turns `y-indexeddb`'s silence into explicit states: `opening`, `active`, `unavailable` (opening failed, or took longer than 4 s: editing continues, the status says the text is held **only in this tab**), and `erased` (deleted from under an open tab: saving stops, nothing throws). The status text says "saved on this device" **only when a copy is really being saved**.

### Demoted while offline

If the page is read-only, a saved copy is active, and the provider still counts unsynced changes, the person is told that changes made on this device were not accepted, and may discard them and reload. Otherwise they would see their own changes on screen and assume everyone else does too.

### The service worker

Built only for production (`vite-plugin-pwa`, Workbox `generateSW`). Its single job is to keep **the app's own files** (`index.html` and the hashed JavaScript and CSS, 6 files, about 960 KiB) so the app can start with no network.

What it must **not** do is as important, and is enforced by configuration:

- It never caches or answers anything under **`/api`**: those answers are personal and live (every one is `Cache-Control: no-store`). `runtimeCaching` is empty and `/api/` is denied as a navigation fallback, so the worker is a pure pass-through there.
- It cannot see WebSockets.
- It **never reloads the page**: it is registered with plain `navigator.serviceWorker.register`, not the plugin's client. A new worker takes over at once (`skipWaiting`, `clientsClaim`, `cleanupOutdatedCaches`) so a fixed release reaches someone who keeps one tab open for a week; files already running keep running and the new ones are used from the next visit.
- nginx serves `/sw.js` with `Cache-Control: no-cache` (a faulty worker must be replaceable at once) and the content-hashed Workbox runtime with a one-year cache. CI checks both, and that the worker precaches and has a `/api` denylist.

## Alternatives considered

- **Wipe on session expiry too.** Strongest privacy, but destroys unsynced work when someone returns after a long absence. Rejected; sign-out is the explicit "leave this computer" signal.
- **Encrypt the saved copy.** Without a secret the user supplies, any key lives in the same browser as the data, so it protects nothing against someone using that profile. Not done; revisit with a passphrase if the threat model needs it.
- **One IndexedDB database for all documents.** Simpler to wipe, but one bad write could damage every document's copy, and `y-indexeddb` is built around one database per document.
- **Skip the service worker.** Then "reopen with no network" only works while the app's tab is still open or the web server is up but the API is down. Rejected: it is the case people mean by "offline".
- **`registerType: 'autoUpdate'` with the plugin's client.** Reloads the page under someone who is typing.

## Consequences

- **Anyone who can use the browser profile can read the saved copies** until the person signs out. Saved data is not encrypted at rest.
- **Build-time dependency growth:** `workbox-build` brings about 270 packages into the *build* image only. None of it ships in the nginx image.
- `y-indexeddb` leaves an internal promise unhandled when opening fails (a console message in a browser); the wrapper handles the failure, the library's own derived promise cannot be reached.
- A write over the device's **quota fails silently** (library behaviour); there is no warning.
- Some browsers, notably Safari, may delete site data (including IndexedDB and the worker) after about a week without a visit. The server copy is the source of truth, so only **unsynced offline edits** are at risk.
- Offline, the saved **role and title can be stale**: someone whose access was removed while they were offline can still read (and edit) their saved copy until the connection returns, at which point the server refuses them and the copy is erased.
- Service workers need HTTPS, or `localhost`. A production deployment must serve the app over HTTPS anyway.
- Offline editing cannot create or delete documents, share them, or change link access: those need the API.
- Not done: cross-tab live sync of the saved copy (each tab syncs through the server), a "last synced" time, storage-quota warnings, and verifying the service worker **update** flow end to end in a browser (it is configured; only first install was exercised).
