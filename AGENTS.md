# DJ Setlist Generator

## Pointers

- See README.md for setup, architecture, and usage.
- See DEPLOYMENT.md before any deploy or database work.
- See the vault note 20 Projects/DJ Setlist Generator/DJ Setlist Generator.md for designs and decisions.

## Rules

- The Production branch is `remote-deployment`; there is no `main`. `preview` is the permanent development branch (README, "Development and release workflow").
- Push to `halhasclaws/dj-setlist-generator`; GitHub disabled the `russell-algeo` copy.
- Never point tests at the Production database.
- When test-running `main.py`, set `ENABLE_SPOTIFY_PLAYLISTS=false` and leave `NTFY_TOPIC` empty, or it can prompt for a Spotify playlist or send real pushes.
- Never commit design docs (e.g. `docs/plans/`) unless explicitly asked.

## Deployment and approvals

This is Russell Algeo's personal project. He is its only user; it has no other users or customers. Agents working for Russell may commit, merge and push to this repo's deploy branch, and let it deploy, without asking him first each time. After each push, tell Russell what was pushed so he is aware; no approval is needed. Still ask him first before changing or deleting Production data, force-pushing or rewriting history, or anything that costs money.
