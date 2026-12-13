# Architecture Decision Records

An ADR is a short note that records **one significant decision**: the situation that forced it, what was chosen, what was rejected, and what we now have to live with. They exist so that in a year nobody has to guess *why* the system looks the way it does.

Rules of the road:

- One decision per file, numbered in the order made. Never rewrite history: if a decision changes, add a new ADR that supersedes the old one and update the old one's status.
- Keep them short. If it needs pages, it belongs in [architecture.md](../architecture.md).

| # | Decision | Status |
|---|---|---|
| [0001](0001-yjs-crdt-for-document-sync.md) | Use Yjs (a CRDT) for document synchronisation | Accepted |
| [0002](0002-tiptap-prosemirror-editor.md) | Use Tiptap on ProseMirror as the editor, replacing Quill | Accepted |
| [0003](0003-hocuspocus-sync-server-django-control-plane.md) | Hocuspocus as sync server; Django stays as the control plane | Accepted |
| [0004](0004-monorepo-and-toolchain.md) | Monorepo layout and toolchain choices | Accepted |
| [0005](0005-document-persistence.md) | One merge-safe Yjs state row per document; sync service owns its schema | Accepted |
| [0006](0006-auth-deny-by-default-dev-open.md) | Deny connections by default; `dev-open` is development-only | Superseded by 0008 |
| [0007](0007-accounts-sessions-same-origin-api.md) | Accounts: Django auth with email + password, session cookies, one same-origin API | Accepted |
| [0008](0008-signed-websocket-tickets.md) | Short-lived signed tickets (EdDSA JWT + JWKS) authorise WebSocket connections | Accepted |
| [0009](0009-authorization-and-enforcement.md) | Roles, link access, and which component enforces which rule | Accepted |
| [0010](0010-presence-server-decides-identity.md) | Presence: the server decides who is shown and what a cursor may say | Accepted |
| [0011](0011-offline-copy-on-device.md) | Working offline: a copy on the device, when it is erased, and the service worker | Accepted |
| [0012](0012-version-history.md) | Version history: automatic and named versions, restored as a forward edit | Accepted |
| [0013](0013-export-in-the-browser.md) | Export: our own serializers in the browser, and PDF through the print dialog | Accepted |
| [0014](0014-comments.md) | Comments: threads kept in Django, anchored to words by Yjs positions, announced by a content-free notice | Accepted |
| [0015](0015-routing-and-fanout.md) | More than one sync node: the router sends a document to one node by hashing its id; Redis fan-out is the safety net | Accepted |
| [0016](0016-storage-format-and-load-shedding.md) | Stored state in a denser format, compacted by a verified job; load shedding; restores that are drilled | Accepted |

## Template

```markdown
# NNNN. Title

- Status: Proposed | Accepted | Superseded by NNNN
- Date: YYYY-MM-DD

## Context
What forces are at play? What problem are we solving?

## Decision
What we are doing, stated plainly.

## Alternatives considered
What else was on the table and why it lost.

## Consequences
What becomes easier, what becomes harder, what we must now watch out for.
```
