#!/usr/bin/env bash
set -euo pipefail
: "${DATABASE_URL:?Set DATABASE_URL to the empty recovery database}"
if [[ $# -ne 1 || ! -f "$1" ]]; then
  printf 'Supply one readable backup filename.\n' >&2
  exit 1
fi
count="$(psql "$DATABASE_URL" -X -A -t -v ON_ERROR_STOP=1 -c "select count(*) from pg_namespace where nspname not like 'pg_%' and nspname not in ('information_schema','public')")"
tables="$(psql "$DATABASE_URL" -X -A -t -v ON_ERROR_STOP=1 -c "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind in ('r','p')")"
if [[ "$count" != 0 || "$tables" != 0 ]]; then
  printf 'Restore requires an empty recovery database.\n' >&2
  exit 1
fi
pg_restore --dbname="$DATABASE_URL" --no-owner --exit-on-error --single-transaction "$1"
printf 'Restore completed. Verify application health and retained records.\n'
