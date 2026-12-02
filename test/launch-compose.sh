#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ ! ${CI:-} || ! ${LAUNCH_STATE_FILE:-} ]]; then
  printf 'Run this clean-install drill in isolated CI with LAUNCH_STATE_FILE set.\n' >&2
  exit 1
fi
if [[ -f deployment/.local.env || -f deployment/.service.env ]]; then
  printf 'The clean-install drill requires a fresh checkout without existing deployment credentials.\n' >&2
  exit 1
fi
umask 077
# A CI cleanup must never target an operator's installed Compose project.
export COMPOSE_PROJECT_NAME="nextgent-launch-${GITHUB_RUN_ID:-$$}-${GITHUB_RUN_ATTEMPT:-1}"
printf 'NEXTGENT_SECRET_KEY=%s\n' "$(openssl rand -hex 32)" > deployment/.service.env
compose=(docker compose --env-file deployment/.local.env -f deployment/local.compose.yaml)
trap '"${compose[@]}" down --volumes >/dev/null 2>&1 || true; rm -f deployment/.local.env deployment/.service.env "$LAUNCH_STATE_FILE"' EXIT
bash deployment/install-local.sh
node test/launch-browser.mjs create
"${compose[@]}" restart platform references
"${compose[@]}" up -d --wait
node test/launch-browser.mjs recover

# The database image supplies matching pg_dump and pg_restore utilities.
set -a
source deployment/.local.env
set +a
db_container="$("${compose[@]}" ps -q db)"
backup_dir="$(mktemp -d)"
chmod 700 "$backup_dir"
source_url="postgres://nextgent:${NEXTGENT_DB_PASSWORD}@127.0.0.1:5432/nextgent"
restore_url="postgres://nextgent:${NEXTGENT_DB_PASSWORD}@127.0.0.1:5432/nextgent_recovery"
backup_tool=(docker run --rm --network "container:${db_container}" -v "$PWD:/repo:ro" -v "$backup_dir:/backup" -w /repo --entrypoint bash postgres:17.12-bookworm)
"${backup_tool[@]}" -c 'export DATABASE_URL="$1"; bash deployment/backup.sh /backup/foundation.dump' sh "$source_url"
"${compose[@]}" exec -T db psql -U nextgent -d nextgent -v ON_ERROR_STOP=1 -c 'create database nextgent_recovery' >/dev/null
"${backup_tool[@]}" -c 'export DATABASE_URL="$1"; bash deployment/restore.sh /backup/foundation.dump' sh "$restore_url"
# Verify that the restore guard refuses a second restore into a populated database.
if "${backup_tool[@]}" -c 'export DATABASE_URL="$1"; bash deployment/restore.sh /backup/foundation.dump' sh "$restore_url"; then
  printf 'Restore incorrectly accepted a populated database.\n' >&2
  exit 1
fi
"${compose[@]}" -f test/recovery.compose.yaml up -d --wait platform
node test/launch-browser.mjs recover
workspace_id="$(node --input-type=module -e 'import fs from "node:fs"; process.stdout.write(JSON.parse(fs.readFileSync(process.env.LAUNCH_STATE_FILE)).workspaceId)')"
"${compose[@]}" -f test/recovery.compose.yaml exec -T -e "LAUNCH_WORKSPACE=$workspace_id" platform node --input-type=module -e '
import { connect, close } from "./src/db.js";
import { resolveSecret } from "./src/secrets.js";
await connect();
try {
  if (await resolveSecret(process.env.LAUNCH_WORKSPACE, "launch-fixture") !== "launch-secret-fixture") {
    throw new Error("Restored credential could not be decrypted");
  }
  console.log("Restored encrypted credential verified");
} finally { await close(); }
'
rm -rf "$backup_dir"
printf 'Clean install, browser journeys, restart, guarded restore and encrypted credential recovery passed.\n'
