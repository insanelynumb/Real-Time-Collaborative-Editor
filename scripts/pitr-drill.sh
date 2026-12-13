#!/usr/bin/env bash
# POINT-IN-TIME RECOVERY DRILL (docs/runbooks/backup-and-restore.md).
#
# Proves, on a throwaway Postgres, that you can get the database back to a chosen moment:
#
#   1. start Postgres with WAL archiving on (every change is also copied, in order, to an archive)
#   2. take a base backup (a copy of the whole database at one moment)
#   3. write some rows, then note the time: THIS is the moment we will want back
#   4. simulate the disaster: delete everything, then write one more row
#   5. throw the database away
#   6. rebuild it from the base backup, replaying the archived changes only up to the noted moment
#   7. check: the rows from before the moment are back, the disaster is not
#
# It uses its own containers and volumes (named pitr-drill-<pid>-*) and removes them afterwards. It does
# not touch the development stack. Needs only Docker. KEEP=1 leaves everything behind for inspection.
#
#   scripts/pitr-drill.sh
set -euo pipefail

IMAGE="${PITR_IMAGE:-postgres:17}"
RUN="pitr-drill-$$"
SOURCE="$RUN-source"
RESTORED="$RUN-restored"
VOLUMES="$RUN-data $RUN-archive $RUN-base $RUN-restore"

say() { printf '\n== %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

cleanup() {
  if [ "${KEEP:-}" = "1" ]; then
    echo "KEEP=1: leaving containers $SOURCE $RESTORED and volumes $VOLUMES in place"
    return
  fi
  docker rm -f "$SOURCE" "$RESTORED" >/dev/null 2>&1 || true
  # shellcheck disable=SC2086
  docker volume rm $VOLUMES >/dev/null 2>&1 || true
}
trap cleanup EXIT

sql() { docker exec -i "$1" psql -U postgres -v ON_ERROR_STOP=1 -tA -c "$2"; }

wait_ready() { # a REAL server answers on TCP; the temporary one the image starts while initialising does not
  local container="$1" tries=0
  until docker exec "$container" pg_isready -q -h 127.0.0.1 -U postgres; do
    tries=$((tries + 1)); [ "$tries" -lt 60 ] || fail "$container did not become ready"
    sleep 1
  done
}

command -v docker >/dev/null || fail "docker is required"

say "1. Postgres with WAL archiving on"
# shellcheck disable=SC2086
for v in $VOLUMES; do docker volume create "$v" >/dev/null; done
# The postgres user inside the image must be able to write to the archive and the backup.
docker run --rm -v "$RUN-archive:/archive" -v "$RUN-base:/base" "$IMAGE" chown postgres:postgres /archive /base
docker run -d --name "$SOURCE" -e POSTGRES_PASSWORD=drill \
  -v "$RUN-data:/var/lib/postgresql/data" -v "$RUN-archive:/archive" -v "$RUN-base:/base" "$IMAGE" \
  postgres -c wal_level=replica -c archive_mode=on \
  -c "archive_command=test ! -f /archive/%f && cp %p /archive/%f" -c archive_timeout=5 >/dev/null
wait_ready "$SOURCE"
sql "$SOURCE" "CREATE TABLE drill (id serial PRIMARY KEY, note text NOT NULL, at timestamptz NOT NULL DEFAULT clock_timestamp())" >/dev/null
sql "$SOURCE" "INSERT INTO drill (note) VALUES ('before-the-backup-1'), ('before-the-backup-2')" >/dev/null

say "2. Base backup"
docker exec "$SOURCE" pg_basebackup -U postgres -D /base/backup -Fp -X stream -c fast
echo "base backup taken"

say "3. More work, then the moment we want back"
sql "$SOURCE" "INSERT INTO drill (note) VALUES ('after-the-backup-1'), ('after-the-backup-2'), ('after-the-backup-3')" >/dev/null
sleep 2
TARGET="$(sql "$SOURCE" "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'")"
echo "target moment: $TARGET"
sleep 2

say "4. The disaster"
sql "$SOURCE" "DELETE FROM drill" >/dev/null
sql "$SOURCE" "INSERT INTO drill (note) VALUES ('written-after-the-disaster')" >/dev/null
echo "rows now: $(sql "$SOURCE" 'SELECT count(*) FROM drill')  (everything was deleted)"
BEFORE="$(sql "$SOURCE" "SELECT archived_count FROM pg_stat_archiver")"
sql "$SOURCE" "SELECT pg_switch_wal()" >/dev/null # close the current segment so it is archived now
tries=0
until [ "$(sql "$SOURCE" "SELECT archived_count FROM pg_stat_archiver")" -gt "$BEFORE" ]; do
  tries=$((tries + 1)); [ "$tries" -lt 30 ] || fail "the archive did not receive the last segment"
  sleep 1
done
echo "archive holds $(docker run --rm -v "$RUN-archive:/archive:ro" "$IMAGE" sh -c 'ls /archive | wc -l | tr -d " "') segments"

say "5. Throw the database away"
docker rm -f "$SOURCE" >/dev/null

say "6. Rebuild from the base backup, replaying only up to the target moment"
STARTED="$(date +%s)"
docker run --rm -v "$RUN-base:/base:ro" -v "$RUN-restore:/var/lib/postgresql/data" "$IMAGE" sh -c '
  cp -a /base/backup/. /var/lib/postgresql/data/
  {
    echo "restore_command = '"'"'cp /archive/%f %p'"'"'"
    echo "recovery_target_time = '"'"'$0'"'"'"
    echo "recovery_target_action = '"'"'promote'"'"'"
  } >> /var/lib/postgresql/data/postgresql.auto.conf
  touch /var/lib/postgresql/data/recovery.signal
  chown -R postgres:postgres /var/lib/postgresql/data
  chmod 700 /var/lib/postgresql/data
' "$TARGET"
docker run -d --name "$RESTORED" -v "$RUN-restore:/var/lib/postgresql/data" -v "$RUN-archive:/archive:ro" "$IMAGE" postgres >/dev/null
wait_ready "$RESTORED"
tries=0
until [ "$(sql "$RESTORED" "SELECT pg_is_in_recovery()")" = "f" ]; do
  tries=$((tries + 1)); [ "$tries" -lt 60 ] || fail "recovery did not finish"
  sleep 1
done
echo "back in $(( $(date +%s) - STARTED )) seconds"

say "7. Check"
NOTES="$(sql "$RESTORED" "SELECT string_agg(note, ', ' ORDER BY id) FROM drill")"
echo "rows after the restore: $NOTES"
EXPECTED="before-the-backup-1, before-the-backup-2, after-the-backup-1, after-the-backup-2, after-the-backup-3"
[ "$NOTES" = "$EXPECTED" ] || fail "expected: $EXPECTED"
echo
echo "PASS: the database is back exactly as it was at $TARGET (the deletion and the row after it are gone)"
