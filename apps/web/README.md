# Set Signal web application

The Next.js app where sets are submitted and the archive is browsed, for users of the DJ setlist generator.

## Status

Live at https://dj-setlist-generator.vercel.app (Vercel project `dj-setlist-generator`); Production branch `remote-deployment`.

## How it works

The app stores everything in Neon and starts GitHub Actions jobs for media processing. Archive pages are rendered from database rows, and the cache is refreshed when a set is published. There is no static-HTML step (`archive:stage` doesn't exist). Diagram: the [main README](../../README.md#how-it-works).

## Layout

- `app/`: pages and API routes.
- `components/`: interface components.
- `lib/`: data access, job dispatch and link-preview cards.

## Setup

From the repository root, with Node 24.15.0 (`.nvmrc`; `package.json` accepts 24.x) and pnpm 10.8.0:

```bash
pnpm install --frozen-lockfile
```

Use the project's private environment file, which Git ignores. It must point at the isolated Neon development branch and app role.

## Usage

```bash
pnpm --filter web dev     # http://localhost:3000
pnpm --filter web test
```

## Operations

- **Deploy:** `deploy-web.yml` deploys Production after the tests pass.
- **Deploy by hand:** follow the [deployment runbook](../../DEPLOYMENT.md). Upload a `git archive` copy from the repository root, because the project's root directory is already `apps/web`, and confirm the existing `dj-setlist-generator` project first.
- **Roll back:** the runbook's rollback checklist.

**Before you act**

- Local development writes to a real database, not an in-memory one. Check which database it resolves to first.
- Don't create another Vercel project from the template defaults, and don't use the root `deploy:*` scripts.

## More

- [Deployment runbook](../../DEPLOYMENT.md): environment variables, Preview access, worker branch routing, release checks and rollback.
- [Main README](../../README.md) and [AGENTS.md](../../AGENTS.md).
- Vault `20 Projects/DJ Setlist Generator/DJ Setlist Generator.md`.

## New sets inbox

Signed-in users get **New sets**, with an unread count, in the profile menu. It opens `/new-sets`: public sets from the last 12 weeks, grouped by week (from Monday, New York time) and artist. Swipe a stack up or down to move through its cards; it loops. Swipe the front card right to mark it read, or tap it to open the set. **Mark read** clears one artist and **Mark all read** clears everything.

A set counts as unread for `NEW_SETS_UNREAD_WINDOW_DAYS` (default 28), or until it is marked read. Read state is in `app.user_set_reads` (migration `0032`), saved with `PUT /api/archive/set-reads`; `GET` on the same address gives the menu's count. Code: `components/archive/new-sets-inbox.tsx`.

## Link previews

Shared links show a 1200x630 PNG card:

- Set pages: the set image, title, artists, track count and length.
- Artist pages: the photo, genres and counts.
- Everything else: `/social-card.png`.

If the artwork takes longer than 4 seconds to download, or is WebP or SVG, the card shows the SS mark instead. Cards must be PNG, because iMessage and most apps don't show SVG. Apps cache previews, so a link shared before a change can keep its old card. Code: `lib/social-card/` and each route's `opengraph-image.tsx`.
