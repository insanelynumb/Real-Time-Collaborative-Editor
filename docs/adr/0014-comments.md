# 0014. Comments: threads kept in Django, anchored to words by Yjs positions, announced by a content-free notice

- Status: Accepted
- Date: 2026-12-04

## Context

People need to discuss a document without changing it: select some words, say something about them, get answers, and mark the thread done. Comments have to stay attached to the **right words while other people keep typing**, work for people who **may not edit**, and not leak to people who may not see them.

Facts that shaped the design, each checked while building:

- **A commenter's WebSocket connection is read-only.** The sync service drops every change such a connection sends ([ADR 0009](0009-authorization-and-enforcement.md)). Anything written *into the shared document* by a commenter would be thrown away, and commenters are the people this feature is for.
- **A Yjs relative position names a character (and the element holding it), not a number**, so it keeps pointing at the same spot as text is inserted or deleted around it. Its JSON form carries **both** `type` (the holding element) and `item` (the character) for a spot inside text. The first version of the server's validator demanded exactly one of the two, passed every unit test written against hand-made anchors, and **rejected every real anchor** until the end-to-end script, which builds anchors with Yjs itself, failed on its first thread.
- **Yjs gives the same position two meanings at an edge.** y-tiptap always converts a selection with the end association "left", so words typed just before the range joined it (mutation-verified). The start is re-associated to the right.
- **Yjs re-creates text, and so orphans anchors, when:** a paragraph becomes a heading, list or quote; a list or quote is toggled; a paragraph is split *before* the commented words; or text is cut and pasted. Measured with a probe, not assumed:

  | Edit | The anchor |
  |---|---|
  | bold, alignment, joining paragraphs, retyping the same text, splitting *after* the words | survives |
  | paragraph to heading/list/quote, Enter *before* the words, cut and paste | orphaned (recovered by the quote, below) |
  | Enter *inside* the commented words | stays, but ends at the split (a known limit) |
- **ProseMirror merges the `class` of overlapping decorations but not any other attribute.** Two threads over the same words, each marked with a `data-` attribute, left the inner one unclickable. Thread identity is therefore a class (`comment-thread-<uuid>`).

## Decision

### Where comments live

In **Django (the control plane)**: `CommentThread` and `Comment` tables, behind a REST API under `/api/documents/<id>/threads`. **Not** in the Yjs document and **not** as ProseMirror marks. The words are highlighted by ProseMirror *decorations*, painted in each browser from the stored anchors and never written to the shared document. That is why a read-only commenter can use them, and why an export, a version restore or an import cannot disturb them.

### Anchoring: a position, and the words as a safety net

A thread stores two Yjs relative positions (`start`, `end`) as validated JSON, plus the selected words (`quote`, whitespace collapsed, at most 300 characters).

- **Validated shape, not meaning.** Each position must name at least one of `item`, `type` and `tname`; `type` and `tname` are alternatives and never both; ids are integers in 0 to 2^53-1; `assoc` is -1 or 0; **unknown keys are refused**, so what is stored is exactly what was validated. Django never interprets a position, and the browser treats it as untrusted too.
- **Finding the words (`locate`).** First the anchor. If it cannot be resolved, or its two ends have met, the quote is searched for in the document: a **unique match inside one block** counts (reported as *approximate*). Zero or several matches means the thread is **lost**: it stays in the panel, with the words as they were, but is not highlighted. Matching a quote that appears twice would highlight the wrong place, which is worse than none.
- **Start and end hang on opposite sides** (start on the character to its right, end on the one to its left), so text typed just outside either edge stays outside and text typed inside joins it.

### Who may do what

| | viewer | commenter | editor | owner |
|---|---|---|---|---|
| read threads | no | yes | yes | yes |
| start a thread, reply | no | yes | yes | yes |
| resolve / reopen a thread | no | yes | yes | yes |
| edit a comment | no | **its author only** | its author only | its author only (the owner's tool is deleting) |
| delete a comment | no | its author | its author | **anyone's** |
| delete a thread | no | its starter | its starter | **any** |

- **An account is required.** Someone with only a link gets `401` however open the link is. A signed-in stranger is judged by what the link gives them (`view` makes them a viewer, so no comments; `edit` makes them an editor, so comments are allowed). The role is computed by the same function as everywhere else.
- Viewers get `403 comments_forbidden`, a code of its own, so the page can say "no access to the discussion" rather than "no access".
- Deleting the last comment of a thread deletes the thread (a thread with nothing in it has nothing to show).
- Every thread, comment and document id in a URL is checked against the document in the URL: a thread id from another document is `404`.

### Limits

2,000 characters per comment; 200 threads per document; 50 comments per thread; 1,000 comments per document; 240 comment writes an hour per account. **Every write takes a row lock on the document inside one transaction**, so the limits are real: ten requests arriving together each see "199 threads" otherwise (a test fires ten at once; removing the lock fails it 3 times out of 3). Database `CHECK` constraints back the text rules.

### Text

Comments are **plain text**: no Markdown, no HTML, shown back as text by the page (never as markup). The server normalises it (Unicode NFC), strips control characters, **bidirectional overrides** (U+202A to U+202E, U+2066 to U+2069) and zero-width characters (the zero-width joiner is kept, since emoji need it), turns CRLF into LF, allows at most one blank line in a row, and trims. A body with nothing left is refused (`422`, with the field named). A quote that is too long is cut, not refused, since it is only a hint.

### Privacy of the answer

A thread and its comments carry the author's **display name** and a `mine` flag. **Never an account id or an email address**; a test and the end-to-end script both look for them in the raw JSON.

### Hearing about changes: a notice with nothing in it

After every write commits, Django publishes `{"documentId": ...}` on the Redis channel `collab:comments-changed`. Each sync node broadcasts the constant stateless message `{"type":"comments.changed"}` **only to connections on that document whose ticket says commenter or above and whose user is signed in** (`anon:` visitors never hear it). Browsers then re-ask the REST API, debounced by 250 ms, and again whenever the connection comes back (notices sent while it was down were missed).

The message carries no text, no ids and no document id, so it cannot leak anything and it cannot be wrong about permissions: **the REST call is what authorises**, every time. The Redis subscriber was extracted from the permission code into a generic `createRedisEvents` and both features use it, so the reconnect behaviour (a node that lost Redis cannot know what it missed) is written once.

### In the browser

- A **Comments** button (with the number of open threads) opens a side panel, shared with History: opening one closes the other. The panel has an **Add comment** bubble beside selected words and a "Comment on selection" button (keyboard route), a draft that keeps the words marked while the comment is written, Open and Resolved tabs, replies, edit, delete (with a confirmation) and resolve/reopen.
- Highlights are decorations kept right three ways, cheapest first: a **local edit** carries the ranges through ProseMirror's own position mapping (no flicker); a **remote edit** re-resolves every range from Yjs; and 150 ms after any local edit the ranges are re-checked against Yjs, because a structural change can make mapped positions wrong. The page is told only when a thread's **status** changes (found, approximate, lost), not when words merely move, so typing does not wake React on every keystroke.
- **Access follows the ticket's role**, not the role the page was first shown. Demoting a commenter to a viewer does not make them read-only (they already were), so only the role says the discussion must go. On losing access the panel closes, the half-written draft and the active thread are forgotten, the highlights are cleared and the cached comments are **removed from memory**; if access returns, the panel does not spring back open and the list is fetched fresh.
- Everything is hidden when printing; offline, the panel keeps what had loaded, says writing needs a connection, and disables the buttons.

## Alternatives considered

- **Store comments in the Yjs document** (a shared map). Commenters are read-only, so their comments would be dropped. It would also send every comment to every viewer, tangle comments with history and restore, and put an unbounded growing structure inside the document everyone loads.
- **ProseMirror marks** (the usual comment extension). A mark is a change to the document, so it needs write access, appears in history and exports, and is visible to viewers.
- **Absolute offsets** (`from`, `to`). They shift when anyone types before them. Relative positions exist to solve this.
- **Send comment data over the WebSocket.** It would make the sync service an authorisation point for a second data type. The content-free notice lets the existing, tested REST permissions stay the only gate.
- **Allow anonymous link visitors to comment.** No accountable author, an easy abuse path, and no way to stop a visitor spamming other than the link being switched off.
- **Save "healed" anchors back to the server** (so a thread found by its words is re-anchored). Left for later: it would turn every reader into a writer of shared data.

## Consequences

- **A thread can lose its place.** The words may be deleted, changed too much, or appear twice. The thread stays, shows the words as they were, and says so. A thread found only by its words is marked approximate.
- **Enter pressed *inside* commented words** leaves the highlight ending at the split. Fixing it means following Yjs's re-created items, which was out of reach.
- **Deleted text lives on in a comment's quote.** If something sensitive is removed from a document, a thread about it still shows those words until someone deletes the thread (the owner can delete any).
- **A malicious commenter can fill all 200 thread slots.** The owner can delete them; there is no per-person cap yet.
- **No comments while offline**: writing needs a connection, and the list is not saved on the device.
- **Not built:** @mentions and email notifications (the app has no outgoing email), comment attachments, comments in exports, a restore that re-anchors comments (a restore edits text like anyone else, and threads follow it or become lost the same way).
- **Channel names** are `COMMENT_EVENTS_CHANNEL` (Django) and `SYNC_COMMENT_CHANNEL` (sync service); they default to the same value and must match, like the permission channel.
- Tests that bite: mutation checks showed the suites fail when the row lock, the role check, the document scoping, the author check, the strict-keys rule, the sync role filter, the anonymous exclusion, the start-edge association, the quote-uniqueness rule, the debounced re-check, the remote re-resolve, the narrowest-thread rule on clicks, the demotion handling and the closed-panel race fix are each removed. The anchor-shape bug above was found by the end-to-end script, not by a unit test, and is now pinned by a test built from a copy of a real Yjs value.
