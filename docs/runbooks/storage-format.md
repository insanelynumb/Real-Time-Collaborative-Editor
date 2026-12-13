# Runbook: the storage format and compaction

[ADR 0016](../adr/0016-storage-format-and-load-shedding.md) explains why. This is how to operate it.

## What changed

Documents (`document_state`) and saved versions (`document_versions`) now record which encoding of the Yjs state they hold, in a `format` column: `1` is what every release before Phase 4 wrote, `2` is about 23 to 59% smaller. This release **reads both**. New saves use `SYNC_STATE_FORMAT` (default `2`). Rows upgrade themselves when a document is saved; `make compact` converts the rest.

## Deploying this release (the order matters)

Nodes from before this release understand **only format 1**. If one reads a format 2 row it sees nonsense. So when old and new nodes will run side by side during the deploy:

1. Set `SYNC_STATE_FORMAT=1` in the environment. Roll the new release out one node at a time ([cluster.md](cluster.md)). New nodes now read both and still write format 1.
2. When **no old node is left**, set `SYNC_STATE_FORMAT=2` and roll the nodes again (or restart them).
3. Optionally run `make compact` to convert what no one has saved since.

If you are replacing every node at once and accept a short outage, skip step 1.

## Compacting

```
make compact ARGS=--dry-run     # look and count; changes nothing
make compact                    # convert everything still in format 1
```

The report says, per table, how many rows were examined, converted, **not smaller** (left alone), **changed meanwhile** (someone saved it while it was being converted: the newer save wins, run it again) and **failed verification**:

```
Converting to format 2:
  documents: 16 examined, 6 converted, 215.2 KB -> 70.9 KB (67% smaller); 9 not smaller, 1 FAILED VERIFICATION
  versions : 8 examined, 6 converted, 215.2 KB -> 70.9 KB (67% smaller); 2 not smaller
```

- It is safe while the service is serving. For each row it converts, **proves** the result is the same document (same state vector, same canonical re-encoding), and replaces it only if the row is still exactly what it read.
- Running it twice does nothing the second time. It never changes `updated_at`.
- **A row that fails verification is left exactly as it was** and the command exits with code 2. A row that is not a valid Yjs update at all is the usual reason. Look at that row; do not force it.
- Options: `--target 1|2`, `--batch N` (rows read at a time, default 100). Run it through `make compact ARGS="..."`.

## Going back

1. Set `SYNC_STATE_FORMAT=1` and restart the nodes, so nothing new is written in format 2.
2. `make compact ARGS="--target 1"` converts everything back. Both directions are verified the same way.
3. Only then roll back to a release from before Phase 4.

## Version hashes

A saved version's `state_hash` is now the hash of the canonical (format 2) form of its state, so a state has one identity whichever format holds it. Hashes written by older code are stale: the worst that happens is **one duplicate automatic version** of an unchanged document. `make compact` rewrites them as it reaches each version.
