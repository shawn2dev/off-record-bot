#!/usr/bin/env bash
set -euo pipefail
umask 077

database="${XP_DATABASE_PATH:-/var/lib/off-record-xp/xp.sqlite}"
directory="${XP_BACKUP_DIRECTORY:-/var/lib/off-record-xp/backups}"
if [[ ! -f "$database" ]]; then exit 0; fi
mkdir -p "$directory"
destination="$directory/xp-$(date -u +%Y%m%dT%H%M%SZ).sqlite"
temporary="$(mktemp "$directory/.xp-backup.XXXXXXXX")"
trap 'rm -f -- "$temporary" "$temporary-wal" "$temporary-shm"' EXIT
sqlite3 "$database" '.timeout 5000' ".backup '$temporary'"
sqlite3 "$temporary" 'PRAGMA journal_mode=DELETE;' > /dev/null
if [[ "$(sqlite3 "$temporary" 'PRAGMA integrity_check;')" != 'ok' ]]; then
  printf '%s\n' 'XP backup integrity check failed.' >&2
  exit 1
fi
mv -- "$temporary" "$destination"
cd "$directory"
find . -type f -name 'xp-*.sqlite' -mtime +6 -delete
printf '%s\n' 'XP database backup verified.'