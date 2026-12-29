# DJ Set Setlist Generator

Turns DJ mixes on YouTube or SoundCloud into setlists with Spotify, YouTube and Discogs links, for Russell: a command-line tool, and a hosted web app that keeps the archive.

## Status

Live at https://dj-setlist-generator.vercel.app, with processing in GitHub Actions on `halhasclaws/dj-setlist-generator`; Production branch `remote-deployment` (there is no `main`), development branch `preview`.

## How it works

1. **Download** the audio and convert it to MP3.
2. **Recognize** it in short overlapping segments with Shazam. FFmpeg cuts segments as they are needed and each batch is deleted after use, so only `BATCH_SIZE` segment files exist at a time and the whole file is never loaded into memory.
3. **Build the setlist:** group and deduplicate detections, drop known false positives, resolve overlaps, and mark gaps as Unknown Track.
4. **Add links and publish:** Spotify, YouTube and Discogs links, then JSON, Markdown and HTML files (CLI) or a page in the archive (web app).

The CLI does all of this on your computer and saves a checkpoint after each batch. The hosted version splits it across GitHub Actions jobs and keeps its state in Postgres:

```mermaid
flowchart LR
  web["Web app (Vercel)"] -->|starts a run| boot["Bootstrap job: download audio"]
  subgraph gha["GitHub Actions: process-set.yml"]
    boot --> lanes["Recognize jobs, or lanes: Shazam"]
    lanes -->|last lane to finish| pub["Publish: build setlist, add links"]
  end
  lanes <-->|windows and results| db[("Neon Postgres")]
  pub -->|callback| web
  web <-->|archive and run state| db
```

## Layout

- Root `*.py`: the CLI and the worker core. `main.py` is the entry point and `config.py` holds most settings.
- `worker/`: the hosted jobs GitHub Actions runs, with their own settings.
- `apps/web/`: the Next.js app on Vercel. `drizzle/`: database migrations shared by the app and the worker.
- `scripts/`: checks, regression tests and database tools. `tests/`: Python tests.
- `docs/`: the guides linked under "More".
- `assets/`, `checkpoints/`, `output/`: local run data, ignored by Git.

## Setup

```bash
git clone https://github.com/halhasclaws/dj-setlist-generator.git
cd dj-setlist-generator
pip install -r requirements.txt
cp .env.example .env
```

1. **Install FFmpeg:** `brew install ffmpeg` (macOS), `sudo apt-get install ffmpeg` (Ubuntu/Debian), or download it from [ffmpeg.org](https://ffmpeg.org/download.html) (Windows).
2. **Add your keys to `.env`:**
   - Spotify, required for Spotify links: create an app at https://developer.spotify.com/dashboard and copy its Client ID and Client Secret.
   - Discogs, optional: at https://www.discogs.com/settings/developers, generate a personal token (`DISCOGS_TOKEN`) or create an OAuth app (`DISCOGS_CONSUMER_KEY` and `DISCOGS_CONSUMER_SECRET`). Then set `ENABLE_DISCOGS=true`.
3. **Before the first run,** change two example values. Clear `NTFY_TOPIC`, because any value sends pushes to that public ntfy.sh topic. Set `ENABLE_SPOTIFY_PLAYLISTS=false` unless you want playlists, because the example file creates them without asking.

### Development setup and tests

No secrets or `.env` are needed. A fresh cloud session takes about a minute.

```bash
# Web app (Node 24 per .nvmrc; Node 22 works with an engine warning)
pnpm install --frozen-lockfile --ignore-scripts
pnpm --filter web test
pnpm --filter web exec tsc --noEmit

# Python worker (CI uses Python 3.11)
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
.venv/bin/python scripts/test-recognition-offline.py   # provider and database connections are blocked
```

`bash scripts/check.sh` runs all of these plus lint and the PostgreSQL regressions (PGlite). It uses `.venv/bin/python` if present. CI runs the same script, and web deploys to Production wait for it.

## Usage

```bash
python main.py "<url>" ["<url>" ...]                      # one or more sets
python main.py "DJ Name" ["Other DJ" ...]                 # find and process all their sets
python main.py --artist "DJ Name" --sets "<url>" "<url>"  # sets you picked, for a named artist
python main.py "<url>" --no-resume                        # ignore checkpoints and start over
```

- Each set gets a JSON, a Markdown and an interactive HTML file in `output/`.
- Sets you pick are filed under the artist, next to any already there, and the artist summary is regenerated.
- **After a crash, run the same command again:** it continues from the last saved batch. Checkpoints are deleted after a successful run when `CLEANUP_CHECKPOINTS=true`, which is the default in the code; `.env.example` sets it to false. With checkpoints kept, use `--no-resume` to process a finished set again. Hosted runs don't use checkpoints; their state is in Postgres.

Settings, output formats, confidence levels and backfill scripts: [docs/cli.md](docs/cli.md).

## Operations

- **Deploy:** push tested changes to `remote-deployment`. Changes to the web app go to Production once the tests pass (`.github/workflows/deploy-web.yml`). Steps: "Development and release workflow" below.
- **Roll back:** the web app, the worker and the database are three separate rollbacks. Checklists: [DEPLOYMENT.md](DEPLOYMENT.md#checklist-rollback-and-incident-recovery).
- **Logs:** job logs are in GitHub Actions. A submission's page in the app shows its events.
- **Stuck runs:** most recover on their own. A run that failed at stage `source_unavailable` will fail the same way again. Read [Stuck Production set runs](DEPLOYMENT.md#stuck-production-set-runs) before fixing one by hand.
- **Start queued work now:** `gh workflow run scheduler.yml -R halhasclaws/dj-setlist-generator -f deployment_target=production`. The hourly schedule is only a backstop; GitHub runs it every few hours.

**Before you act**

- **A pushed worker or workflow change is live for the next run at once, without waiting for tests.** Run `bash scripts/check.sh` before pushing to `remote-deployment`.
- Never force-push, rewrite or delete `preview` or `remote-deployment`. GitHub doesn't prevent it.
- Never point tests at the Production database.
- Neon's Free plan allows 5 GB of data transfer a month, and every new connection counts. Keep worker code on the reused connection (`worker.db.connect()`). Storage is capped at 1 GB a branch, and inserts fail past it. The weekly refresh stops for the rest of the month at `DISCOVERY_REFRESH_MONTHLY_WINDOWS` (300,000 windows, about 2.4 GB of transfer), pauses while Neon's own transfer meter is at `DISCOVERY_REFRESH_TRANSFER_PAUSE_GB` (4 GB, needs `NEON_API_KEY`), waits while `ops.segment_hits` holds `DISCOVERY_REFRESH_MAX_STORED_WINDOWS` (100,000 windows, about 350 MB of storage; a published set's Shazam results are deleted a day after it publishes), and the jobs pages poll only while someone is using them: [Database connections and data transfer](docs/recognition.md#database-connections-and-data-transfer).
- YouTube downloads use a burner account's cookies, stored as the repository secrets `YOUTUBE_COOKIES_B64` and `YOUTUBE_USER_AGENT`. Setup, rotation and bot checks: [YouTube access](docs/recognition.md#youtube-access).
- Changes to Production data, and anything that costs money, need Russell's yes: [Deployment authorization](DEPLOYMENT.md#deployment-authorization).

## More

| Read | For |
|---|---|
| [docs/cli.md](docs/cli.md) | Settings, output, confidence levels, link matching, backfill scripts |
| [docs/recognition.md](docs/recognition.md) | How hosted runs work: lanes, throttling, publishing, recovery, the scheduler |
| [DEPLOYMENT.md](DEPLOYMENT.md) | Production and Preview map; release, validation and rollback checklists |
| [apps/web/README.md](apps/web/README.md) | The web app: local development, new sets inbox, link previews |
| [AGENTS.md](AGENTS.md) | Rules for agents |
| Vault `10 Projects/DJ Setlist Generator/DJ Setlist Generator.md` | History, incidents and decisions |

## Artist discovery

Give the tool a DJ name instead of a link and it will:

1. **Search** YouTube and SoundCloud for recorded sets (Boiler Room, HOR, Cercle and so on).
2. **Filter** out anything shorter than `MIN_SET_DURATION_MINUTES`.
3. **Review the candidates with AI** (hosted app only, for submissions by an app admin). Sonnet profiles the artist, Haiku judges each candidate, and Opus takes a second look at the unsure ones. This drops namesakes, talks, single tracks, fan mixes and related acts' sets. Candidates that are still unsure are processed like the accepted ones, so a wrong set can reach the archive.
4. **Process** each set. `MAX_SETS_PER_ARTIST` limits how many.
5. **Write an artist summary** (`artist_summary.md`, `.html` and `.json`). Artist photos come from Spotify and Discogs and are checked by genre overlap.

The command line doesn't run the review, so check the sets it finds. If the `claude` CLI is installed there, it also runs deeper SoundCloud searches, which find more wrong sets; `DISCOVERY_DEEP_SOUNDCLOUD=false` turns those off.

The hosted review uses the `CLAUDE_CODE_OAUTH_TOKEN` secret (from `claude setup-token`), so it counts against the Claude plan rather than a per-call bill. **If the review can't run or fails part way,** the discovery is held: nothing is queued, and the scheduler tries it again, at least 3 hours later. Admins see the profile, namesakes and rejected candidates in the "Discovery AI review" panel on the submission page.

Code: `discovery_review.py` (review rules and model names), `dj_set_discovery.py` (search and near-duplicate merging).

### Weekly refresh of covered artists

From Friday 10 AM to the end of Saturday, Pacific time, the web app repeats discovery for artists it has already covered, so new sets are there for the Saturday morning brief. Only sets not already processed are reviewed and queued. Rules and settings: [docs/recognition.md](docs/recognition.md#weekly-refresh-of-covered-artists).

## Archive and local output

The web app renders the archive from Neon. Files in a local `output/` folder belong to the CLI, and regenerating them publishes nothing. Importing or backfilling archive data needs a separately reviewed data and cache update.

## Development and release workflow

1. **Develop on `preview`,** the permanent development branch. Fetch first and keep other agents' work; never reset the branch to resolve a conflict. That branch doesn't have `scripts/check.sh`, so run the commands under "Development setup and tests".
2. **Push to `preview` only when no Preview runs are in flight,** because the push moves the Preview worker at once. It doesn't build the Preview web app. Deploy that exact commit by hand, hold new submissions until it is live, and confirm the web deployment and the worker run use the same commit. Steps: [Permanent Preview branch](DEPLOYMENT.md#permanent-preview-branch) and the [validation checklist](DEPLOYMENT.md#checklist-validate-a-new-preview-candidate).
3. **Push to `remote-deployment`** with a normal push; a pull request is optional and no approval is needed. Run `bash scripts/check.sh` first, and tell Russell what was pushed.
4. **Bring `remote-deployment` back into `preview`:** fast-forward when possible, otherwise a reviewed normal merge. Keep `preview`.

Moving Preview to another branch, address or trust rule has its own order: [Moving Preview](DEPLOYMENT.md#moving-preview-to-another-branch-or-origin).
