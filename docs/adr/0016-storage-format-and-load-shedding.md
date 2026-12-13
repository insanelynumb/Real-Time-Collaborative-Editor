# 0016. Stored state in a denser format, compacted by a verified job; load shedding; restores that are drilled

- Status: Accepted
- Date: 2026-12-08

## Context

The plan said "compact the stored state, because it only ever grows" ([ADR 0005](0005-document-persistence.md)). Measuring first showed that premise was **mostly wrong**, which changed what is worth building:

- **The stored row is already about as small as the live document.** A save merges the incoming state first (`mergeUpdates([incoming, stored])`), so the row is the live encoding. Re-encoding it through a fresh document saved 0 to 1%. A "re-merge" compaction job would have been pointless.
- **The encoding is the real lever.** Yjs update format 2 is **23 to 59% smaller** than format 1 (580 KB to 445 KB on a document with 20,000 operations from four writers). CPU is equal (encode ~9 ms, merge ~11 ms on that document). Postgres already compresses large values (TOAST), which is why the saving on disk is smaller than on the wire.
- **Most of the bytes are in history, not in the live row.** Every saved version is a whole copy of the document ([ADR 0012](0012-version-history.md)).
- **Real development data is tiny** (the largest state was 500 bytes), so the saving is a property of production-sized, heavily edited documents. On six deliberately edit-heavy test documents (3,000 scattered insertions and deletions each) the job turned 215 KB into 71 KB (67%).
- **Hocuspocus' per-connection rate limit counts messages, not bytes.** One connection could send 50 messages a second of up to 8 MB each.
- **A backup that has never been restored is a hope.** The tool used to test one has to be able to fail.

## Decision

### Format 2, stored beside the bytes

- `document_state` and `document_versions` get `format smallint NOT NULL DEFAULT 1 CHECK (format IN (1,2))` (migration `0003`). **Everything reads both formats**; what leaves the store is normalised to format 1, so nothing else changes.
- **New saves are written in format 2** (`SYNC_STATE_FORMAT`, default 2). A save converts the incoming state, merges it with the stored row of **either** format, and writes the result, so rows upgrade themselves as people use them.
- **A state has one identity across formats.** `state_hash` is the SHA-256 of the canonical (format 2) form, so "is this already in the history?" gives the same answer for the same text whichever format holds it. A hash written by older code is stale and causes at most one duplicate automatic version, repaired when the job reaches it.

### The compaction job (`make compact`)

`node dist/compact.js [--dry-run] [--target 1|2] [--batch N]` converts what is left, **versions included** (where most bytes are). For every row it:

1. converts it;
2. **proves** the result is the same document: same state vector and the same canonical re-encoding (anything that is not a valid update is counted as a failed verification and left exactly as it was);
3. skips it if it would not be smaller;
4. replaces it with a **compare-and-swap** (`WHERE format = old AND sha256(state) = what was read`), so a save that lands meanwhile is never overwritten; it is counted and the job says to run it again.

It never changes `updated_at` (conversion is not an edit, and automatic versions are timed from it), is safe while the service is serving, does nothing the second time, and exits with code 2 if anything failed verification. `--target 1` converts back.

### Rolling upgrade

This release **reads** both formats. Nodes from before it understand only format 1. So during a rolling deploy: ship with `SYNC_STATE_FORMAT=1`, wait until no old node is running, then switch to `2`. To go back: set `1`, run `make compact ARGS="--target 1"`. See the [runbook](../runbooks/storage-format.md).

### Load shedding (what one node will take on)

| Limit | Default | What happens |
|---|---|---|
| open connections per node (`SYNC_MAX_CONNECTIONS`) | 5000 | upgrade refused with `503` and `Retry-After: 5`. Counts connections that never finish authenticating, so they cannot fill a node for free |
| documents held per node (`SYNC_MAX_DOCUMENTS`) | 2000 | a document the node does not hold is refused (`Unavailable`, 4503); joining one it already holds never is, so people already working are not turned away |
| bytes per second per connection (`SYNC_MESSAGE_BYTES_PER_SECOND`) | 1 MiB | the connection is closed (4429). The burst is one maximum-size message |

The router adds a per-address connection limit, and a `503` from a full node is retried on the next node ([ADR 0015](0015-routing-and-fanout.md)).

### Backups

PITR (WAL archiving plus a base backup) is the production design; `scripts/pitr-drill.sh` (`make restore-drill`) **proves** it on a throwaway Postgres: base backup, writes, a noted moment, a deletion of everything, then a restore to just before it. It takes about 15 seconds, restores in about 3, and was checked with a negative control (restore without the target time) that correctly fails by bringing the deletion back. `make backup` is a quick logical dump. See the [runbook](../runbooks/backup-and-restore.md).

## Alternatives considered

- **Re-merge the stored row.** Measured: saves 0 to 1%.
- **An update log with periodic snapshots.** The classic answer, and strictly more machinery (replay, a log table, a compaction schedule) for a saving the encoding already gives most of.
- **Convert everything in one migration.** Slow on a big table, and not reversible if a bug is found afterwards; the lazy upgrade plus a verified job is both.
- **A per-document size cap.** Not built (below).

## Consequences

- Stored state is smaller by up to the amounts above, with no change to what clients see.
- The job's safety rests on the proof and the compare-and-swap, each **mutation-tested**: removing the swap lets a conversion overwrite a concurrent save; removing the proof accepts a wrong conversion; replacing `updated_at` is caught.
- **Not built: a limit on one document's size.** A malicious editor is bounded only by the byte rate and the connection limits, and could still grow a document by about 1 MiB a second. That needs a product decision (what is a document allowed to be?), so it is flagged rather than guessed.
- **The byte limit has a trade-off:** after a very large first sync, small messages are refused until the bucket refills (about 8 seconds per 8 MB at the default rate).
- The database role used by the sync service is still a single superuser in development; a least-privilege role is tracked for Phase 5.
