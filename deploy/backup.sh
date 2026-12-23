#!/usr/bin/env bash
# Saves one database backup a day and keeps the newest 14.
set -uo pipefail
backup_folder="${BACKUP_FOLDER:-/backups}"

while true; do
  file="$backup_folder/resort-$(date -u +%Y-%m-%d).dump"
  if pg_dump --format=custom --file="$file.partial"; then
    mv "$file.partial" "$file"
    echo "Backup saved: $file"
  else
    rm -f "$file.partial"
    echo "Backup FAILED" >&2
  fi
  find "$backup_folder" -maxdepth 1 -name 'resort-*.dump' | sort -r | tail -n +15 | while read -r old; do rm -f "$old"; done
  [ "${RUN_ONCE:-}" = "yes" ] && break
  sleep 86400
done
