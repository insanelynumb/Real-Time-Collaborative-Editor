# Runbook: backups and restoring

Everything that matters is in Postgres: accounts, documents, comments, version history. Redis holds nothing that cannot be rebuilt (rate-limit counters, the cache, in-flight notices). **If Postgres is restored, the system is restored.**

## Two kinds of backup

| | What it is | Restores to | Use |
|---|---|---|---|
| **Point-in-time recovery (PITR)** | A base backup plus every change since, archived in order | **Any moment** between the base backup and now | Production. "Someone deleted a document at 14:07: give me the database as of 14:06" |
| **A logical dump** (`make backup`) | One file with the whole database at one moment | That moment | A quick safety copy before an upgrade or a risky command |

A restore you have never practised is a hope. **`make restore-drill` proves PITR end to end in about 15 seconds** on a throwaway Postgres (it touches nothing real): a base backup, some writes, a noted moment, a deletion of everything, then a restore to just before it. It checks the rows come back and the deletion does not, and it was verified to fail when the target time is left out. Run it after any change to how Postgres is configured or hosted.

## Setting PITR up in production

Run this on whatever hosts Postgres (a managed service usually does all of it for you; check that point-in-time restore is on and what its retention is).

1. Turn archiving on, and keep the archive somewhere that is **not** the database's own disk:
   ```
   wal_level = replica
   archive_mode = on
   archive_command = 'test ! -f /archive/%f && cp %p /archive/%f'    # or your object store's tool
   archive_timeout = 60                                               # at most a minute of work sits in an unarchived segment
   ```
2. Take a base backup on a schedule (daily is common) with `pg_basebackup -D <dir> -Fp -X stream -c fast`.
3. Keep base backups and WAL for as long as you want to be able to go back. A base backup is only useful together with the WAL that follows it.
4. **Monitor the archive.** `SELECT archived_count, failed_count, last_archived_time FROM pg_stat_archiver` must keep moving; a stuck archive makes the database's disk fill up with unarchived WAL.

The development stack's Postgres is **not** set up this way, on purpose: it is for development.

## Restoring to a moment

This is what the drill does (read `scripts/pitr-drill.sh`; it is short):

1. Stop the broken database. Do not delete it until the restore is verified.
2. Copy the newest base backup that is **older than** the target moment into a new, empty data directory.
3. Add to `postgresql.auto.conf`:
   ```
   restore_command = 'cp /archive/%f %p'
   recovery_target_time = '2026-12-08 14:06:00+00'
   recovery_target_action = 'promote'
   ```
   and create an empty file called `recovery.signal` in the data directory.
4. Start Postgres. It replays the archived changes up to the target moment and then opens for writes.
5. Check the data, then point the application at it. **Restart the sync nodes**: they hold documents in memory and would otherwise save the old state over what you restored.

Recovery time is the base backup copy plus replaying the WAL since it. In the drill it is 3 seconds; for a real database it scales with its size and with how much WAL there is since the base backup, which is a reason to take base backups often.

What you can lose: at most the work since the last archived segment (`archive_timeout`), plus whatever people had in their browsers, which **comes back by itself** the next time they connect: the editor keeps its own copy of every document and sends what the server lacks.

## A logical dump

```
make backup                                     # writes backups/collab-<time>.dump (ignored by git)
```

To restore into an empty database:

```
docker compose exec -T postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists --no-owner' < backups/collab-<time>.dump
```

`pg_restore --list < backups/collab-<time>.dump` shows what the file holds without restoring it. The dump contains every account (password hashes) and every document: treat the file like the database itself, and never commit it.
