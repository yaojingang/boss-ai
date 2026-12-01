#!/bin/sh
set -eu
umask 077
export PGPASSWORD="$(cat /run/secrets/postgres-password)"
backup() {
  temporary="$(mktemp /backups/boss-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX)"
  trap 'rm -f "$temporary"' EXIT INT TERM
  pg_dump --format=custom --no-password --file="$temporary"
  pg_restore --list "$temporary" >/dev/null
  final="$temporary.dump"
  mv "$temporary" "$final"
  trap - EXIT INT TERM
  printf 'Backup saved: %s\n' "${final##*/}"
}
backup
if [ "${1:-}" = "--once" ]; then exit 0; fi
while sleep 86400; do backup; done
