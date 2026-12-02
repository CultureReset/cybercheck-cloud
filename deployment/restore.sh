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
# Roles are cluster-wide and are not in a database dump. Policies and grants in
# the dump reference this one, so a recovery cluster must have it first.
psql "$DATABASE_URL" -X -q -v ON_ERROR_STOP=1 -c "do \$\$ begin if not exists (select 1 from pg_roles where rolname='nextgent_tenant') then create role nextgent_tenant nologin; end if; end \$\$"
pg_restore --dbname="$DATABASE_URL" --no-owner --exit-on-error --single-transaction "$1"
printf 'Restore completed. Verify application health and retained records.\n'
