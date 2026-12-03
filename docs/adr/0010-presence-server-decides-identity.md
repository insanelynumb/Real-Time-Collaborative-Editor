# 0010. Presence: the server decides who is shown, and what a cursor may say

- Status: Accepted
- Date: 2026-12-03

## Context

"Who is here, and where is their cursor" is called **presence**. In Yjs it travels as **awareness**: every client publishes a small JSON state, and the server relays it to everyone else. The protocol has **no notion of ownership**. Any client may:

- publish a state for **any** client id (impersonating a collaborator),
- publish a "this client left" removal for **any** client id (blanking someone out),
- put **any JSON** in its state (a forged name, or megabytes of junk that is then sent to every person in the document),
- publish as many client ids as it likes.

Read-only people publish presence too (watching is not editing), so this is open to viewers and link visitors as well. Architecture invariant 4, "the server never trusts the client for identity or cursor labels", therefore has to be **enforced**, not hoped for.

Facts verified against Hocuspocus 4.9.0 and Tiptap 3.35 while building:

- `beforeHandleAwareness` hands the server each inbound update as a `Map<clientId, state>` plus the set of removals, together with the connection's verified `context`. Editing those collections rewrites what is relayed.
- Hocuspocus records which connection owns which client id (`document.getClients(connection)`), and removes a connection's clients when it closes.
- A client **never sees the server-rewritten version of its own state**: the rewritten update keeps the sender's clock, and a sender ignores an update that is not newer than its own.
- The cursor plugin (`@tiptap/y-tiptap`) publishes `cursor` as `RelativePosition` **objects**, and `JSON.stringify` writes their unset fields as `null` (unlike `Y.relativePositionToJSON`, which omits them). It also publishes a `lastSelection` bookkeeping field, and **removes the cursor when the editor loses focus**.
- `HocuspocusProvider` can batch outgoing messages (`flushDelay`); awareness collapses to the latest state per client.
- A held-down key means about 40 keystrokes a second, each changing the text **and** moving the cursor: about 80 messages a second if each is sent alone.

## Decision

**Every inbound awareness update is rewritten by the server before anyone else sees it** (`apps/sync/src/presence.ts`, wired in `server.ts`):

1. **WHO.** `user` is built by the server from the signed ticket: the name, a colour, and a presence id. Whatever the client sent is ignored. Link visitors, who have no name, appear as `Anonymous` plus four characters so they can be told apart.
2. **WHAT.** Only a strictly validated `cursor` survives (two relative positions, bounded string lengths, no unknown keys, `null` accepted for unset fields). Every other key is dropped, including `lastSelection`, which no one else needs.
3. **OWNERSHIP.** A connection may publish only client ids it owns or newly claims, and removes only its own. A new id already owned by another connection is refused (impersonation); removing an id it does not own is refused (blanking out); at most 4 ids per connection (a browser tab uses one). Refusals are logged once per connection, not once per message, and not for the last "I am leaving" message of a connection that is already closing.
4. **Colours** come from a fixed palette of twelve, each at least 4.5:1 against the white label text (checked by a test). A person's colour is derived from their id so it is the same every time, unless a collaborator already has it; the same person in two tabs keeps one colour.
5. **Presence id** = a short hash of (document, account id): lets others recognise "the same person in two tabs" without being handed account ids. It is pseudonymous, not secret.
6. **The server tells each connection who it is**, once, with a stateless message on connect (`presence.self`: id, name, colour), because of the "never sees its own rewrite" fact above. The page uses it to draw "You" in the colour everyone else sees, and to hide the person's other tabs from the "who is here" list.

**The browser validates what it receives anyway** (`apps/web/src/collab/presence.ts`): a colour must be `#rrggbb` and a name bounded text, or the entry is ignored. A client that trusted its server blindly would turn one server bug into a script-injection bug. Tiptap's caret extension also checks the colour and renders names as text nodes.

**Batching is part of the design.** The web app sets `flushDelay: 100`. Without it, holding a key sends about 80 messages a second, above the per-connection limit of 50 a second, and an ordinary person is disconnected. A test demonstrates both halves: an unbatched client is hung up on, a batching client typing the same thing is not.

## Alternatives considered

- **Trust the client, and only sanitise on display.** Every other participant's browser then becomes the enforcement point, including old or modified ones. Rejected.
- **Throw from the hook to reject a bad update.** Hocuspocus prints a stack trace per thrown error; a flooder could fill the log. Rewriting or dropping the offending entries is silent.
- **A separate, lenient rate limit for awareness.** More moving parts; with batching the ordinary traffic is well inside the one existing limit, and a hostile client is closed by it.
- **Use the account id as the presence id.** Simpler, but it hands every collaborator (including link visitors) the account ids of everyone else.

## Consequences

- A client's own presence state, as seen by itself, is **not** what others see. Anything in the page that needs "how do I look to others" must use the `presence.self` message.
- The cursor of someone whose editor is not focused is **not shown** (the editor library removes it). In a background browser tab no caret appears. This is the library's behaviour, kept.
- Presence is relayed to read-only people, so a viewer's name and cursor are visible to editors. That is intended.
- Presence is ephemeral and lossy by design; it is never persisted.
- **A bug that only a real browser found:** the first version of the cursor schema allowed unset reference fields to be *absent* but not `null`, so it rejected every genuine cursor and no carets ever appeared. Its unit and integration tests passed because they built cursors with `Y.relativePositionToJSON`, which omits nulls. Tests now use the exact wire form (`JSON.parse(JSON.stringify(position))`) and the end-to-end script sends a real cursor.
- Not done: per-user (rather than per-connection) limits; a "follow this person" feature; showing the last known position of someone who has left the editor.
