# DJ Setlist Generator

Read [README.md](README.md) first, and [DEPLOYMENT.md](DEPLOYMENT.md) before any deploy or database work.

## Setup and tests

- Web: `pnpm install --frozen-lockfile --ignore-scripts` (Node 24).
- Python worker: `python3 -m venv .venv && .venv/bin/pip install -r requirements.txt` (CI uses Python 3.11).
- All checks: `bash scripts/check.sh`. Run it before pushing. No secrets or `.env` needed; CI runs the same script, and Production deploys wait for it.

## Architecture

- `apps/web/`: Next.js app on Vercel (catalogue, jobs, inbox, internal API).
- Python files at the repo root: the worker that downloads, recognizes and enriches sets. It runs in GitHub Actions (`.github/workflows/process-set.yml`); `main.py` is the entry point.
- `drizzle/`: database migrations for Neon Postgres, shared by the web app and the worker.
- `scripts/`: checks, regression tests and database tools.

## Conventions

- The Production branch is `remote-deployment`; there is no `main`. `preview` is the permanent development branch (README, "Development and release workflow").
- Push to `halhasclaws/dj-setlist-generator`; GitHub disabled the `russell-algeo` copy.
- Never commit design docs (e.g. `docs/plans/`) unless explicitly asked.

## Hard boundaries

- Never point tests at the Production database.

## Deployment and approvals

This is Russell Algeo's personal project. He is its only user; it has no other users or customers. Agents working for Russell may commit, merge and push to this repo's deploy branch, and let it deploy, without asking him first each time. After each push, tell Russell what was pushed so he is aware; no approval is needed. Still ask him first before changing or deleting Production data, force-pushing or rewriting history, or anything that costs money.
