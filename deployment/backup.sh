#!/usr/bin/env bash
set -euo pipefail
: "${DATABASE_URL:?Set DATABASE_URL for the database to back up}"
if [[ $# -ne 1 || -e "$1" ]]; then
  printf 'Supply a new backup filename. Existing files are preserved.\n' >&2
  exit 1
fi
umask 077
temporary="$(mktemp "$1.partial.XXXXXX")"
trap 'rm -f "$temporary"' EXIT
pg_dump --dbname="$DATABASE_URL" --format=custom --no-owner --file="$temporary"
pg_restore --list "$temporary" >/dev/null
# Hard linking prevents a concurrent backup from replacing an existing artifact.
ln "$temporary" "$1"
printf 'Backup created.\n'
