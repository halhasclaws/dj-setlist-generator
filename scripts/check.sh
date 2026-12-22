#!/usr/bin/env bash
# Every pass/fail check for this repo in one place. CI runs it
# (.github/workflows/shared-recognition-tests.yml, which deploy-web.yml waits
# on), and any session can run it from a fresh clone after the installs in
# README.md "Development setup and tests": `bash scripts/check.sh`. No secrets or .env are
# needed, and provider and database sockets are blocked. Stops at the first
# failure with a non-zero exit.
set -euo pipefail
cd "$(dirname "$0")/.."

# Python: $PYTHON if set, else the repo's .venv, else python3.
PY="${PYTHON:-}"
if [ -z "$PY" ]; then
  if [ -x .venv/bin/python ]; then PY=.venv/bin/python; else PY=python3; fi
fi
PY="$(command -v "$PY")"

echo "== Python offline regressions (provider and database sockets blocked)"
"$PY" scripts/test-recognition-offline.py

echo "== Web tests (vitest)"
pnpm --filter web test

echo "== Web typecheck"
pnpm --filter web exec tsc --noEmit

echo "== Web lint"
NODE_PATH="$(dirname "$(realpath apps/web/node_modules/eslint-config-next)")" pnpm --filter web lint

echo "== PostgreSQL-engine regressions with synthetic fixtures (PGlite)"
pg_tmp="$(mktemp -d)"
trap 'rm -rf "$pg_tmp"' EXIT
npm install --ignore-scripts --no-audit --no-fund --prefix "$pg_tmp" \
  @electric-sql/pglite@0.5.15 drizzle-orm@0.45.1 >/dev/null
export PGLITE_PACKAGE_ROOT="$pg_tmp/node_modules/@electric-sql/pglite"
export NODE_PATH="$pg_tmp/node_modules"
export PYTHON="$PY"
node scripts/test-shared-recognition-store-pglite.mjs
node scripts/test-shared-continuation-pglite.mjs
node scripts/test-jobs-list-pglite.mjs

echo "All checks passed"
