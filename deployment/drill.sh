#!/usr/bin/env bash
# Restore and rollback drill against disposable databases. Never point either
# URL at production: the source is modified to simulate a bad release.
#
#   DRILL_SOURCE_URL  a migrated database (the drill seeds and then damages it)
#   DRILL_TARGET_URL  an empty database, ideally on a different cluster, so the
#                     restore also proves it does not depend on cluster-level state
#
# Prints a PASS/FAIL line per check and exits non-zero on the first failure.
set -euo pipefail
: "${DRILL_SOURCE_URL:?}" "${DRILL_TARGET_URL:?}"
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
export PGOPTIONS="-c client_min_messages=warning"
sql() { psql "$1" -X -A -t -v ON_ERROR_STOP=1 -c "$2"; }
pass() { printf 'PASS  %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1" >&2; exit 1; }

counts() { sql "$1" "select string_agg(relname || '=' || n, ',' order by relname) from (
  select c.relname, (xpath('/row/n/text()', query_to_xml('select count(*) as n from platform.' || quote_ident(c.relname), false, true, '')))[1]::text as n
  from pg_class c join pg_namespace s on s.oid = c.relnamespace where s.nspname = 'platform' and c.relkind = 'r') t"; }

# Seed one identifiable row so an empty-but-valid restore cannot pass.
marker="drill-$(date +%s)"
ws="$(sql "$DRILL_SOURCE_URL" "select id from platform.workspaces limit 1")"
[[ -n "$ws" ]] || fail "source has no workspace to seed (register one first)"
sql "$DRILL_SOURCE_URL" "insert into platform.usage_events(workspace_id,meter,quantity,detail) values ('$ws','drill.marker',1,'{\"marker\":\"$marker\"}')" >/dev/null

before="$(counts "$DRILL_SOURCE_URL")"
DATABASE_URL="$DRILL_SOURCE_URL" bash "$here/backup.sh" "$work/good.dump" >/dev/null
pass "backup created and listable"

# 1. Restore drill
DATABASE_URL="$DRILL_TARGET_URL" bash "$here/restore.sh" "$work/good.dump" >/dev/null
after="$(counts "$DRILL_TARGET_URL")"
[[ "$before" == "$after" ]] || fail "row counts differ after restore: $before != $after"
pass "restored row counts match for every platform table"
[[ "$(sql "$DRILL_TARGET_URL" "select count(*) from platform.usage_events where detail->>'marker' = '$marker'")" == 1 ]] || fail "marker row missing after restore"
pass "marker row present after restore"
policies="$(sql "$DRILL_TARGET_URL" "select count(*) from pg_policies where schemaname='platform' and policyname='tenant_isolation'")"
[[ "$policies" -gt 0 ]] || fail "row-level security policies missing after restore"
pass "row-level security policies restored ($policies)"
[[ "$(sql "$DRILL_TARGET_URL" "select count(*) from public.schema_migrations")" == "$(sql "$DRILL_SOURCE_URL" "select count(*) from public.schema_migrations")" ]] || fail "migration history differs"
pass "migration history matches"

# 2. Rollback drill: a bad release destroys data; recovery is the pre-release backup.
sql "$DRILL_SOURCE_URL" "drop table platform.usage_events cascade" >/dev/null
[[ "$(sql "$DRILL_SOURCE_URL" "select to_regclass('platform.usage_events') is null")" == t ]] || fail "simulated bad release did not apply"
pass "simulated bad release damaged the source"
sql "$DRILL_TARGET_URL" "drop schema platform cascade; drop schema if exists appdata cascade; drop schema if exists appdata_archive cascade; drop table public.schema_migrations" >/dev/null
DATABASE_URL="$DRILL_TARGET_URL" bash "$here/restore.sh" "$work/good.dump" >/dev/null
[[ "$(sql "$DRILL_TARGET_URL" "select count(*) from platform.usage_events where detail->>'marker' = '$marker'")" == 1 ]] || fail "rollback did not bring back the damaged table"
pass "rollback to the pre-release backup recovered the damaged table"
printf 'Drill complete.\n'
