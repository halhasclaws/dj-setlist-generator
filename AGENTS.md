# AGENTS.md

Read [README.md](README.md) first, and [DEPLOYMENT.md](DEPLOYMENT.md) before any deploy or database work. This file holds only rules for agents; project information goes in the README. CLAUDE.md is its mirror: keep both files, and change them together.

## Setup and tests

Run `bash scripts/check.sh` before pushing (setup is in the README, "Development setup and tests"). Never point tests at the Production database.

## Git Workflow

- **Never commit design docs** (e.g. `docs/plans/`) unless explicitly asked. Writing a design doc is a planning artifact — it stays local until the user says to commit it.
- Commit and push code changes as "Deployment and approvals" below describes: no per-commit approval is needed.

## Deployment and approvals
This is Russell Algeo's personal project. He is its only user; it has no other users or customers. Agents working for Russell may commit, merge and push to this repo's deploy branch, and let it deploy, without asking him first each time. After each push, tell Russell what was pushed so he is aware; no approval is needed. Still ask him first before changing or deleting Production data, force-pushing or rewriting history, or anything that costs money.
