#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/.."
umask 077
if [[ ! -f deployment/.local.env ]]; then
  (set -o noclobber; printf 'NEXTGENT_DB_PASSWORD=%s\n' "$(openssl rand -hex 24)" > deployment/.local.env)
fi
docker compose --env-file deployment/.local.env -f deployment/local.compose.yaml up -d --build --wait
docker compose --env-file deployment/.local.env -f deployment/local.compose.yaml exec -T platform node reference-apps/publish.mjs
printf 'Open http://localhost:4310/node/\n'
