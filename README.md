# DJ Set Setlist Generator

Automatically generate setlists from DJ mixes on YouTube or SoundCloud, complete with Spotify/YouTube/Discogs links.

## Features

- Download audio from YouTube and SoundCloud
- Automatic track recognition using Shazam
- DJ artist discovery mode — pass a DJ name and auto-discover all their recorded sets
- Curated artist mode — hand-pick URLs for a named artist (for sets discovery missed or obscure artists)
- Multiple confidence levels (HIGH/MEDIUM/LOW) based on detection count and density
- Handles unknown/unrecognized tracks
- Spotify/YouTube/Discogs link enrichment (toggleable)
- YouTube and SoundCloud timestamp deep-links
- Crash recovery with automatic checkpointing
- Outputs in JSON, Markdown, and interactive HTML formats
- Explorer UI — redesigned liquid glass master index, artist pages, and set detail views with search, sort, and facet filtering
- Artist profile images fetched from Spotify and Discogs, validated via genre overlap
- Resume from where you left off after crashes
- Push notifications via ntfy.sh (optional)

## Development and release workflow

Use the permanent `preview` branch for development. The repository's main/Production branch is currently named `remote-deployment`; there is no separate branch named `main`. Authorized direct, non-forced pushes do not require a PR or approving GitHub review. The default-branch ruleset continues to block force pushes and branch deletion.

1. Fetch the latest refs and inspect the working tree before editing. Coordinate concurrent agents working on `preview`; preserve other work and never force-push or reset it to resolve a conflict.
2. Develop and run local checks on `preview`. Before pushing a worker/app change, coordinate a quiet development queue and avoid new Preview submissions during the transition. A push advances the worker ref immediately, but does not move the stable web alias. Freeze the candidate, build that exact commit with Preview configuration, verify development routing, and assign the stable alias before running bounded live checks. Confirm that the web deployment and worker run use the same commit; a matching branch name alone is not enough.
3. Review the diff and run the required checks in [DEPLOYMENT.md](DEPLOYMENT.md). When explicitly authorized to commit, publish and release, integrate the tested changes from `preview` into `remote-deployment` with a normal, non-forced push or an optional PR. Integration and deployment still require the applicable release approval; development does not authorize a Production release.
4. Keep `preview` after changes reach mainline. Reconcile the reviewed mainline changes back into `preview`, using a non-forced fast-forward when ancestry permits. If the branches have diverged, review a normal merge rather than discarding either side.
5. Verify the resulting Preview deployment and stable alias before resuming work. Updating a branch does not automatically move the stable Preview alias. Do not delete the permanent branch as post-merge cleanup.

**Preview configuration:** the worker ref is `preview`. Before a ref or deployment cutover, verify the narrowly scoped callback trust and workflow inputs, then build the exact candidate with the Preview configuration and assign the stable alias. Retain the old branch/trust until bounded checks pass. See the [migration checklist](DEPLOYMENT.md#permanent-preview-branch-migration) for required ordering and the recorded migration baseline. This workflow does not rename or replace Production.

## Development setup and tests

Same steps as `.github/workflows/shared-recognition-tests.yml`. A fresh cloud session finishes them in about a minute (installs about 30s, tests about 30s). No secrets or `.env` needed.

```bash
# Web app (Node 24 per .nvmrc; Node 22 works with an engine warning)
pnpm install --frozen-lockfile --ignore-scripts
pnpm --filter web test                 # vitest
pnpm --filter web exec tsc --noEmit

# Python worker (CI uses Python 3.11)
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
.venv/bin/python scripts/test-recognition-offline.py   # provider and database sockets blocked
```

All of these checks, plus lint and the PGlite PostgreSQL regressions, run in one script: `bash scripts/check.sh` (uses `.venv/bin/python` if present). CI runs the same script, and Production deploys wait for it.

Never point tests at the Production database.

## Installation

### 1. Install Python dependencies
```bash
pip install -r requirements.txt
```

### 2. Install FFmpeg

- **macOS:** `brew install ffmpeg`
- **Ubuntu/Debian:** `sudo apt-get install ffmpeg`
- **Windows:** Download from [ffmpeg.org](https://ffmpeg.org/download.html)

### 3. Configure API credentials

Copy the example environment file and fill in your credentials:
```bash
cp .env.example .env
```

Edit `.env` and add your credentials:

#### Spotify (Required for Spotify links)
Get credentials from: https://developer.spotify.com/dashboard
- Create an app
- Copy Client ID and Client Secret
- Add to `.env`

#### Discogs (Optional)
Get credentials from: https://www.discogs.com/settings/developers
- Option A: Generate a personal access token → set `DISCOGS_TOKEN`
- Option B: Create an OAuth app → set `DISCOGS_CONSUMER_KEY` + `DISCOGS_CONSUMER_SECRET`

## GitHub Actions YouTube Auth

The current CI bootstrap path uses direct runner egress plus authenticated yt-dlp requests:

- `YOUTUBE_COOKIES_B64`: Base64-encoded Netscape cookie export from a burner YouTube account
- `YOUTUBE_USER_AGENT`: matching browser user agent from the same session
- `GH_PAT`: optional fine-grained token with repo secrets write access so CI can rotate `YOUTUBE_COOKIES_B64` after a successful run. The rotation step is best effort (`continue-on-error`): a failed secret write never fails the job
- `PROCESS_SET_MAX_ACTIVE_RUNS`: app-side cap for how many `process-set` workflow runs may be active at once (default `10`)

`process-set` now runs without the WARP proxy by default. On March 28, 2026, direct-egress bootstrap succeeded on three development test runs for:

- `https://www.youtube.com/watch?v=UOhLcspytqo`
- `https://www.youtube.com/watch?v=5Ud1afYDzFU`
- `https://youtu.be/3CCFIMrPpDY?si=X6QGDK7yfi554xW4`

If YouTube bot-detection starts failing again in GitHub-hosted runners, re-add WARP to the `bootstrap` job in `.github/workflows/process-set.yml`:

```yaml
services:
  warp:
    image: ghcr.io/mon-ius/docker-warp-socks:v5
    ports:
      - 9091:9091
    options: >-
      --health-cmd "curl -fsSx socks5h://127.0.0.1:9091 https://cloudflare.com/cdn-cgi/trace | grep -q warp=on"
      --health-interval 10s
      --health-timeout 5s
      --health-start-period 30s
      --health-retries 6
```

Then set the bootstrap step proxy env:

```yaml
- name: Bootstrap set run
  env:
    HTTPS_PROXY: socks5h://localhost:9091
  run: python -m worker.jobs.process_set --phase bootstrap --set-run-id "${{ github.event.inputs.set_run_id }}"
```

## Usage

### Process a single URL
```bash
python main.py "https://www.youtube.com/watch?v=xxxxx"
```

### Process multiple URLs
```bash
python main.py "url1" "url2" "url3"
```

### Artist discovery mode — find and process all sets by a DJ
```bash
python main.py "Dyed Soundorom"
```

### Multiple artists
```bash
python main.py "Artist One" "Artist Two"
```

### Curated artist mode — hand-picked URLs for a named artist
```bash
python main.py --artist "Dyed Soundorom" --sets "url1" "url2"
```

Outputs nest under the artist directory (same as discovery mode). If the artist already has sets from a previous discovery run, the new sets are added and the artist summary is regenerated to include everything.

### Force restart (ignore checkpoints)
```bash
python main.py "https://www.youtube.com/watch?v=xxxxx" --no-resume
```

## Stuck and failed Production sets: automatic recovery

Production set runs (GitHub-hosted runners, `process-set.yml`) recover on their own in these cases (Dec 20, 2026):

- **A workflow ends without pausing its recognition.** The finalizer used to leave such a run alone, so it stayed at `recognizing / queued_recognition` with no workflow behind it and kept an active-run slot. It now requeues it as a continuation when nothing is in flight (completed windows kept, claimed leases back to pending), counting each such retry against the 3-attempt limit. State that really is uncertain (a request in flight, `review_required`, malformed state) still waits for reconciliation, and now records a `set_run.recognition_requires_reconciliation` event instead of stopping silently.
- **Backstop in the scheduler.** Each scheduler tick also requeues shared-recognition runs whose heartbeat is older than 8 hours (no GitHub job lives that long) and whose state is clean, through the same guarded requeue, with a `set_run.requeued` event (`recovery: orphaned_shared_run`). Hal's local D06 runs (stage `local_*`) are never touched. The scheduler cron is hourly but fires only every few hours on GitHub (see "Scheduler timing" below), so this backstop can take that long.
- **The cookie rotation step can't fail a run.** On Dec 17 the GitHub secrets API returned HTTP 500 after four Ben UFO bootstraps had finished; the job was marked failed, recognition was skipped, and the runs sat for three days. That step is now `continue-on-error` in `process-set.yml` and `discover-artist.yml`.
- **WARP can't fail a discovery (Dec 22, 2026).** `discover-artist.yml` routes yt-dlp through a WARP SOCKS container. On Dec 18 and Dec 22 the container couldn't reach Cloudflare from the runner; each health probe hung for curl's 5-minute connect timeout and the job failed after about 28 minutes, so that artist's weekly refresh (Phil Weeks on Dec 22) was lost until the next week. The probes now time out after 20 s, a stuck container is recreated once, and if WARP still isn't healthy after about 3 minutes discovery runs on direct runner egress with the cookie jar (the same way `process-set` downloads from YouTube), with a warning in the run log. Internal callbacks to the app (`worker.callbacks.post_callback`) never use the job's proxy, and a failed dispatch right after discovery is recorded as `submission.dispatch_deferred` instead of failing the discovery, because the finalize step dispatches anyway.

A source that is gone for good fails once, at bootstrap, instead of after three full retries: `worker/source_availability.py` recognizes yt-dlp's specific messages for an offline livestream with no recording, age-restricted, copyright-blocked, private, removed and region-blocked videos, and SoundCloud's 404 (deleted or private) and geo restriction. The set run fails with stage `source_unavailable` and an error summary that starts "Source unavailable:", plus a `set_run.source_unavailable` event. The GitHub workflow run itself ends green: bootstrap exits cleanly with the output `source_unavailable=true`, recognition and publishing are skipped, and finalize dispatches the next work, so a red `process-set` run always means the pipeline failed. Bot checks, 403s, timeouts, a bare "Video unavailable" and "This content isn't available" (it clears on retry) stay ordinary retryable failures; the job log's `Worker phase failed:` line names the error, yt-dlp's reason and the line of code. Artist discovery (and the weekly refresh) skips a source that failed this way in the last 30 days, then tries it again once.

## Crash Recovery

The tool automatically saves progress as it runs — after each batch of segments is recognized and after the download completes.

If the script crashes or you interrupt it (Ctrl+C):

1. Simply run the same command again
2. It will automatically resume from the last saved batch
3. It will skip already-completed work and continue from where it left off

Example:
```bash
# First run - crashes mid-recognition
python main.py "https://www.youtube.com/watch?v=xxxxx"

# Second run - automatically resumes
python main.py "https://www.youtube.com/watch?v=xxxxx"
```

Checkpoints are stored in the `checkpoints/` directory and are automatically cleaned up after successful completion.

## Configuration

Edit `.env` to customize behavior:

### Feature Toggles
```bash
ENABLE_SPOTIFY=true                   # Spotify link enrichment (requires API credentials)
ENABLE_YOUTUBE=true                   # YouTube link enrichment (no API key needed!)
ENABLE_DISCOGS=false                  # Discogs link enrichment (requires token)
ENABLE_SPOTIFY_PLAYLISTS=true         # Enable Spotify playlist creation
AUTO_CREATE_SPOTIFY_PLAYLIST=false    # Skip prompt, auto-create playlist
CREATE_SET_PLAYLISTS=true             # Set to false to skip per-set playlists; artist playlist still gets populated
ENABLE_HTML_OUTPUT=true               # Generate interactive HTML setlist
```

### Artist Profile Settings
```bash
ARTIST_IMAGE_MIN_GENRE_OVERLAP=0.2    # Minimum genre overlap ratio to accept an artist profile image (0.0–1.0)
```

### Notifications (ntfy.sh)
```bash
NTFY_TOPIC=                           # Set to your ntfy.sh topic to enable push notifications
```

### Artist Discovery Settings
```bash
DISCOVERY_RESULTS_PER_QUERY=20        # Results fetched per search query
MIN_SET_DURATION_MINUTES=20           # Minimum set duration to include
MAX_SETS_PER_ARTIST=0                 # Max sets per artist (0 = no limit)
DISCOVERY_AI_REVIEW=auto              # auto = AI review for admin submissions when Claude is usable, off = never
DISCOVERY_DEEP_SOUNDCLOUD=auto        # deeper SoundCloud searches; auto = only when the AI review runs
DISCOVERY_PROFILE_MODEL=sonnet        # writes the artist profile the review judges against
DISCOVERY_REVIEW_MODEL=haiku          # judges every candidate
DISCOVERY_ESCALATE_MODEL=opus         # second look at the candidates Haiku is unsure about (off = none)
```

### Recognition Settings
```bash
SEGMENT_DURATION=30           # Seconds per recognition segment
SEGMENT_OVERLAP=15            # Overlap between segments (catches transitions)
MIN_CONFIDENCE_THRESHOLD=8    # Detection count threshold for confidence scoring
```

### Crash Recovery Settings
```bash
ENABLE_CHECKPOINTS=true       # Enable crash recovery
CHECKPOINT_INTERVAL=10        # Save progress every N recognitions
```

### Shazam Recognition Settings
```bash
RECOGNITION_TIMEOUT=15        # Seconds before timeout per segment
BASE_DELAY=0.3                # Random delay range (0 to BASE_DELAY) between requests
```

### Retry Settings (JitterRetry for 429 handling)
```bash
MAX_RETRIES=5                 # Retry attempts before giving up
MAX_BACKOFF_DELAY=30          # Maximum backoff cap in seconds
JITTER_INTERVAL_SIZE=4.0      # Random jitter range is (0, size^2) seconds
```

### Concurrency Settings
```bash
CONCURRENT_RECOGNITIONS=5     # Number of parallel Shazam requests
BATCH_SIZE=20                 # Segments processed per checkpoint
```

### Quota Throttling
```bash
QUOTA_COOLDOWN_DURATION=180   # Seconds to pause when rate limited (default: 3 min)
```

### Cleanup Settings
```bash
CLEANUP_TEMP_FILES=true       # Delete downloaded audio after completion
CLEANUP_CHECKPOINTS=true      # Delete checkpoint files after completion
```

### Clustering and overlap settings

`MIN_CLUSTER_SIZE`, `MIN_CLUSTER_DENSITY` and `MIN_UNKNOWN_GAP_SIZE` control clustering; `OVERLAP_RESOLUTION_ENABLED` and `OVERLAP_THRESHOLD` control overlap resolution. Defaults are in `config.py`.

### False-Positive Suppression
- Known bad tracks live in `false_positive_rules.json` at the project root.
- `setlist_builder.py` loads that file and removes any matching clustered track before overlap resolution.
- Matching prefers `shazam_track_id`; if no ID rule matches, it falls back to normalized `artist` + `title`.
- Checkpoints remain raw: Shazam hits still get saved there, and suppression only affects setlist building and downstream outputs.

### Enriched link matching

Spotify matching retains initials and short title words, requires the complete title (or an explicit version suffix), and requires artist identity evidence. Genre overlap alone does not confirm a recording. ISRC lookups verify the identifier returned by Spotify. YouTube search results are checked against artist/title metadata; a different artist credit requires a Discogs release that corroborates the track title. Search failures and rejected candidates remain unverified, rather than proving catalog absence.

New output carries `link_matching_version: 2` and `platform_matches` with the matched provider title, artists, URL, and matching reason. Set pages prefer confirmed Spotify, then confirmed YouTube, before historical links. An explicit per-set rejection cannot be replaced by a stale canonical track URL. Historical records without this evidence remain legacy records; deploying this code or regenerating HTML does not revalidate them. The existing `backfill_enrichment.py` fills metadata for stored URLs and does **not** rematch them. Repair existing links only through a separately reviewed, targeted re-enrichment or correction, including dependent Spotify artwork/audio features and archive cache refreshes.

## Output

The tool generates three files per set in the `output/` directory:

### 1. JSON file
Structured data with all track information and metadata.

### 2. Markdown file
Human-readable setlist with timestamps and clickable links.

### 3. HTML file
Interactive setlist using the explorer UI: embedded YouTube/SoundCloud player, clickable mix timeline, track cards with timestamp deep-links, search, sort (timeline, BPM, artist, confidence), facet filtering by genre/label, compact density toggle, and a floating playback pill. Open in any browser.

Example markdown output:

    # DJ Set Name

    **By:** DJ Name
    **Duration:** 1:30:00

    ## Tracklist

    ### 1. Artist - Track Name 🟢
    **Time:** 0:00 – 6:30
    **Confidence:** HIGH (15 detections)
    **Links:** [Spotify](https://...) • [YouTube](https://...) • [Discogs](https://...)

## Confidence Levels

Confidence is calculated from detection count and cluster density:

- 🟢 **HIGH** - 15+ detections, or 10+ detections, or 8+ detections with high density
- 🟡 **MEDIUM** - 5+ detections with high density, or 3+ detections with very high density
- 🟠 **LOW** - Fewer detections or sparse recognition pattern
- ⚪ **UNCERTAIN** - Unknown track / unrecognized gap

## How It Works

1. **Download** audio and convert to MP3
2. **Stream: Segment + Recognize** — FFmpeg extracts segments on-the-fly (no full-file RAM load); each batch is recognized via Shazam in parallel, then segment files are immediately deleted. Only `BATCH_SIZE` (~20) segment files exist on disk at any time
3. **Save checkpoints** after each batch
4. **Build setlist** — cluster and deduplicate detections, suppress known false positives, resolve overlaps, fill gaps with Unknown Track entries
5. **Enrich and output** — add Spotify/YouTube/Discogs links, save JSON, Markdown, and HTML files

### Shared recognition store and locking (worker)

Hosted runs (`worker/jobs/shared_recognition.py`) keep durable recognition evidence in Postgres. Many recognize slots share one run. Each window's reservation and response live in its own `ops.segment_hits` row. The run-level counters (`requests`, `throttle_requests`, `in_flight`/`in_flight_count`) live in `set_runs.source_metadata.shared_recognition`.

- Only `begin`, `prepared` and `pause` lock the run row for the whole transaction. These are rare.
- Per-window steps (`claim_lease`, `state`, `missing_indices`, `settle_lease`) use a fenced read and take no run lock.
- `reserve` and `finish` lock only their lease and window. They then change the run counters with one atomic `UPDATE` that re-checks the fence and budget (`counter_sql`). `reserve` folds the window insert into the same statement. So the run row is locked for one statement plus the commit, and there is no read-modify-write.

This removed the `shared_storage_error` lock and statement timeouts seen with about 14 slots per set (D06, Dec 2026). The same code runs against Neon and Hal's local D06 store, and it needs no migration.

**Neon data transfer (Dec 2026).** Neon's Free plan allows 5 GB of transfer a month, and it counts every byte the database sends, including each connection's TLS and login handshake (about 5.8 KB, measured). So:

- `worker.db.connect()` reuses one connection per thread (`ReusableConnection`) instead of opening one per helper call. A call made while that connection is busy gets its own temporary connection, as before; one idle over 30 s is pinged before reuse and replaced if dead. `WORKER_DB_REUSE=off` brings back a fresh connection per call.
- Lanes re-check cancellation and ownership every `CANCEL_POLL_SECONDS` (default 30, was 2) with one small read (`get_run_activity`), and the fenced read returns only the recognition state. A cancel still stops a lane within one window or that interval.
- Publishing reads only the Shazam fields aggregation uses (`list_segment_hits`: the match list and the track's ISRC), about 0.7 KB per window instead of 5.8 KB.

Processing cost about 52 KB of transfer per Shazam window before Dec 22, and 17 KB after the first round.

Measured on Hal's local D06 runs (Dec 2, 2026): at 10 lanes, 0 lock or statement timeouts and 0 slot deaths across 802 windows, and throughput rose from 30.8 to 35.9 windows/min. At 15 lanes the machine runs out of CPU (15 timeouts in 40 min, 3 restarted slots), so use 10 lanes there.

Each recognize slot is a lane, one GitHub runner with its own IP, as on Hal's local runner. Since Dec 8, 2026 a lane waits out Shazam's 429s in place with its own exponential backoff (60 s doubling to 1 h per wait, with no limit on 429 retries). Lanes are isolated:

- A 429 sets a cooldown on its own window and the lane's own recognizer only. It no longer pushes back the run's `next_allowed_at`, so it never parks the set or delays other lanes.
- A window's cooldown and 429 streak count only the current job's attempts, so a fresh job on a fresh runner never inherits an earlier runner's backoff.
- A lane's session runs 5 h 40 min (`WORKFLOW_SECONDS`, or `RECOGNITION_SESSION_SECONDS`), inside the recognize job's 355-minute timeout and GitHub's 6 h job limit. That limit is the only fallback: when a lane's next wait would pass it, the lane stops, and after the last lane ends `finalize` requeues the run and dispatches a fresh job straight away.

**Throttle passes on GitHub runners (from Dec 8, 2026, evening).** The hour-long doubling waits left one stuck window blocking a lane for hours (Baby Rollen's set sat at 316 of 343 windows). Shazam's data showed a retry within a few minutes succeeds about half the time, while waits over 10 minutes rarely help. Closer to the pre-Duet behaviour (a flat 60 s cooldown), `process-set.yml` sets `THROTTLE_PASS_LADDER_SECONDS=60,60,60,60,60` and `THROTTLE_PASS_JITTER_SECONDS=10`:

- A throttled window gets up to 5 tries. After each 429 that window alone waits 60 s plus a few random seconds. The lane's other request keeps going.
- Still throttled at about 5 minutes, the window goes back in the lane's queue as a normal window, due again 60 s later. The lane works through the rest of the batch, then a new pass gives each window still missing 5 more tries.
- There is no cap on passes and no special case when only throttled windows remain. A pass that sends no request (run paused, budget spent) ends the lane's work on that batch, so it never spins.
- Only the job deadline ends a lane. Its unfinished batch is settled as failed with every finished window kept, `finalize` requeues it, and the fresh job's waits start again at 1 minute.
- A throttled window is still never a result: it stays unfinished and missing, never a no-match.

With the setting empty (the default, and Hal's local runner) the doubling backoff above is unchanged.

**30 s trial (Dec 8, 2026): back to 60 s.** The 60 s waits worked on 8 live sets (3,411 windows, 1,981 throttles): a retry after the wait succeeded 83% of the time, then 74%, 67% and 65% on tries 3 to 5, and only 1 window needed a second pass. A trial on 8 similar sets with `30,30,30,30,30` (3,402 windows, the same 45-47% throttled on the first try) was no faster: a retry after 30 s succeeded only 34% of the time, then 60%, 61% and 45%, so the throttles rose to 3,260 and 39 windows needed a second pass, while a throttled window still took 85 s on average (84 s at 60 s). The ladder is back to `60,60,60,60,60`.

**In-job publishing (from Dec 8, 2026, night, Production only).** Each set's process-set run has its own publish job, but GitHub runs at most 20 jobs at once across all runs, and a new job queues behind every job queued before it. With 8 sets running, finished sets waited up to 44 minutes for a runner to publish. Now the recognition lane that finishes last publishes the set on the runner it already holds:

- After its recognition step, every lane runs `--phase claim-publish`. One conditional update on `ops.set_runs` (`claim_inline_publish()`) succeeds only when every lease is completed, the run is unpublished, not cancelled and owned by this workflow run, and no lane of this workflow run has claimed yet. Concurrent claims serialise on the row lock, so exactly one lane wins; the claim is kept in `source_metadata.inline_publish_claim`.
- Only the winning lane installs the publish dependencies and runs `--phase publish`, the same command as the publish job. The Spotify and Discogs keys are set on that step alone, so the recognition step never sees them.
- All three steps are `continue-on-error`, so a publishing problem never fails the recognition job. The separate `publish` job still runs after every lane: it publishes as before if the lane didn't, and only repeats the post-publish bookkeeping when the set is already published.
- A lane that starts after its set is already published (for example a runner that took 17 minutes to install ffmpeg) now stops cleanly instead of failing its job, so the run stays green.
- First live batch (Dec 8, 2026): 8 sets went live 13 to 76 minutes after submission (median 37), against 61 to 84 minutes (median 63) for a similar batch the same afternoon before this change.
- Preview keeps the separate publish job only, because its callbacks need a GitHub OIDC token that recognition jobs don't get.
- **The publishing lane also starts queued sets (Dec 21, 2026).** Publishing in the lane marks the set completed at once, which frees its slot in `claim_next_dispatchable_set_run`, but until Dec 21 only the `finalize` job dispatched the next set, and `finalize` (with the `publish` job before it) waits for a runner behind every queued recognition lane. On Dec 20-21 that wait was a median 25 minutes and up to about an hour per set (125 sets), so queued sets sat next to free slots and looked stalled; the manual scheduler runs at 05:05 and 07:05 UTC on Dec 21 only filled those slots early. GitHub was at its 20-job limit the whole time, so nothing was actually stuck. Now, when the lane's publish step succeeds, a `Start queued work` step calls `/api/internal/dispatch-pending` (`dispatchPendingWork`, the same slot-counted, advisory-locked dispatch finalize uses) on the runner the lane already holds. It is `continue-on-error`, and `finalize` still dispatches as before, so a failed call only falls back to the old timing.

The Dec 8 `resume-when-due` job is gone, because no 429 leaves the run waiting on a cooldown any more. The durable per-window evidence from Nov 10 stays: every attempt and response is recorded, a request with an unknown outcome is never resent, and a throttled window is retried, never saved as a no-match.

When the store refuses a request, the transport reports it as `recognition_request_not_authorized: <Class>(<code>)`, for example `RecognitionFence(shared_storage_error)`. It includes the reason only when that is a constant snake_case code, never free text.

The SQL admission check in `reserve()` (`admit_sql()`) is built at call time from `WORKFLOW_SECONDS`, the same value `budget_reason()` uses. Until Dec 8, 2026 it was built once at import, so Hal's D06 runner, which raises the session length from its hooks after import, kept a 3600 s limit in the SQL only. After one hour of a session the SQL refused every request, `refused()` found no Python-side reason and raised `RecognitionFence(shared_owner_or_scope_changed)`, and every lane died at once as `recognition_request_not_authorized`. It showed up whenever a set needed more than an hour, which became most sets once Shazam's 429 rate rose on Dec 7 (about 30% → 55–60% of requests).

Tests that use real PostgreSQL binaries (any build; pgcrypto is optional):

```bash
export RECOGNITION_TEST_PG_BIN=/path/to/postgres/bin
python scripts/test-recognition-locks-postgres.py        # lock timeout / rollback / fence semantics
python scripts/test-recognition-contention-postgres.py   # 14 slots on one run, slow host; CONTENTION_SLOTS/WINDOWS/LATENCY
```

## Artist Discovery Mode

Pass a DJ name instead of a URL to auto-discover and process all their recorded sets:

```bash
python main.py "Dyed Soundorom"
```

The tool will:
1. Search YouTube and SoundCloud for recorded sets (Boiler Room, HOR, Cercle, etc.)
2. Filter by minimum duration (`MIN_SET_DURATION_MINUTES`)
3. AI review (when the `claude` CLI is installed): Sonnet writes a short profile of the artist,
   Haiku judges each candidate against it (keep, reject or unsure), and Opus takes a second
   look at the ones Haiku is unsure about. Rejected candidates (namesakes, talks, single tracks,
   other people's mixes) are dropped; unsure ones stay queued for review. A Dec 2026 backtest
   on 1,433 labelled candidates caught 96% of wrong sets and rejected 4 of 1,181 real ones.
   First live run (Jump Source, 2026-12-13): 10 candidates, 1 rejected (someone else's vinyl
   mix with Jump Source in the tracklist), 9 real sets queued.
   - In the GitHub `discover-artist` workflow the review runs on a Claude subscription token
     (`CLAUDE_CODE_OAUTH_TOKEN` secret, from `claude setup-token`), so it counts against the
     plan's usage rather than a per-call bill.
   - It only runs for submissions an app admin made (`authn.user_profiles.is_admin` of the
     submission's requester). The worker's database role cannot read `authn`, so the app looks
     the flag up when it dispatches and passes it as the workflow's `requester_is_admin` input.
     Everyone else gets discovery without the review or the deep SoundCloud searches.
   - Before discovery, two tiny Claude calls check the plan still has usage. If they fail
     (out of usage, expired or signed-out token), or the review fails part way, an admin's
     discovery is held: nothing is queued, the submission ends `failed` with an error summary
     starting "Held: AI review unavailable", and a `submission.discovery.review_held` event says
     why. The scheduler queues that artist again about 3 hours later, in or out of the weekend
     window, with a `submission.review_held_retry` event. `DISCOVERY_REVIEW_REQUIRED=false` in
     the workflow environment brings back queuing without the review.
   - Admins see the artist profile, the namesakes and the rejected candidates in a
     "Discovery AI review" panel on the submission page.
   - Groups and members are kept apart. The profile lists a group's members (and their solo
     projects), or a solo artist's groups, as related acts instead of aliases, and the review
     rejects a set billed as a related act (kind `related`). So a Jump Source discovery doesn't
     keep Priori's solo sets, and a Priori discovery doesn't keep Jump Source sets. If the model
     still lists a related act as an alias, the code drops it from "Performs as".
   - The review sees the start of each upload's description and rejects fan or tribute mixes of
     the artist's tracks (kind `tracklist`) and another DJ's set at a night that "presents" the
     artist (kind `other`), even when the title is only the artist's name.
   - Near-duplicate merging is stricter, because a wrong merge loses a real set with the upload it
     was merged into: uploads on different sites need a shared title word beyond the format, a
     shared series name ("Boiler Room x", "Mix Series") is not enough, and two shows of the same
     series on different days stay apart even when only one title has a year. Styled Unicode titles
     ("P͚r͚i͚o͚r͚i͚") match the plain name. Found Dec 2026: about a dozen real Priori and Project Pablo sets were
     lost this way.
   - When discovery runs again for a submission, rejected and skipped candidates it doesn't
     find again stay on record, so the panel still shows what was dropped and why.
4. Process each set through the full pipeline
5. Generate a combined artist summary (`artist_summary.md`, `artist_summary.html`)

Limit the number of sets processed with `MAX_SETS_PER_ARTIST` in `.env`.

### Scheduler timing (hourly cron, best effort)

The `scheduler` workflow (`.github/workflows/scheduler.yml`) calls `/api/internal/scheduler`, which recovers stale leases and runs, cleans up expired operations data and dispatches queued work. Since Dec 20, 2026 its cron is hourly, at :17 (it was `*/15`). GitHub treats scheduled runs as best effort, and on the halhasclaws mirror it fired the `*/15` cron only every 3 to 17 hours (72 scheduled runs from Nov 20 to Dec 20, 2026), so expect gaps of a few hours. That is accepted (Russell, Dec 20): the scheduler is a backstop. Every set finalize, every in-lane publish (since Dec 21) and every normal enqueue already calls `dispatchPendingWork`, which fills all free run slots, and a paused set is requeued and dispatched by its own finalize. What waits on the scheduler: recovery of orphaned or stale runs, starting the weekly Friday refresh of covered artists, cleanup, and queued work added straight to the database. A concurrency group keeps at most one running and one waiting scheduler run per target. A run with nothing to do takes about 5 to 10 seconds of runner time. To run it now: `gh workflow run scheduler.yml -R halhasclaws/dj-setlist-generator -f deployment_target=production`.

### Weekly refresh of covered artists (web app)

The scheduler (`/api/internal/scheduler`, `apps/web/lib/jobs/weekly-refresh.ts`)
re-runs public artist discovery for artists the site already covers, so their new sets get
processed without a manual submission.

- **Once a week, from Friday morning.** By default (`DISCOVERY_REFRESH_WINDOW=weekend`) the
  refresh queues artists only from Friday 10 AM to Saturday 11:59 PM Pacific, so the week's new
  sets are published before the Saturday morning brief. It opens Friday morning because GitHub
  fires the scheduler cron only every 5 to 10 hours, and stays open through Saturday in case the
  start is very late. Inside it, every covered artist whose latest discovery is more than 2 days
  old is due. Besides the scheduler, every `dispatchPendingWork` call (a set publishing or
  finalizing, a discovery finishing, a manual submit) queues the next due artists, so the batch
  starts on any activity and keeps going between cron runs. Outside the window that call returns
  before touching the database. Discovery takes 3 to 4 minutes per artist, 2 at a time, and sets
  publish at about 10 an hour, so a batch that starts by 8 PM Friday finishes about 90 new sets
  by 6 AM Saturday. `DISCOVERY_REFRESH_WINDOW=always` restores a rolling refresh any day, due
  after `DISCOVERY_REFRESH_DAYS` (default 7).
- Manual discoveries from the site are not held for the window: they are queued and dispatched
  at once, and they count against the active limit below.
- An artist is covered when an earlier public artist discovery for that name has at least one
  completed set run, and it is never refreshed while one of its discoveries is queued or running.
- At most `DISCOVERY_REFRESH_MAX_ACTIVE` (default 2) public artist discoveries are queued or
  running at once, counting manual ones, so the refresh never piles onto a busy queue. The
  oldest due artists go first. An advisory lock stops two scheduler runs queueing the same artist.
- The refresh copies the name and aliases of the artist's latest discovery. It is requested by
  that discovery's requester when they are an admin, otherwise by the first admin, so the AI
  review runs.
- In a re-run the worker leaves out every source an earlier public discovery for the artist
  already completed (by its main URL or any of its links) before the AI review, so only new
  sets are reviewed and queued, and nothing is stored for the known ones. YouTube also gets a
  newest-first search (`ytsearchdate`) per name, so fresh uploads aren't buried by older ones.
- A re-run that finds nothing new ends `completed` with a `submission.discovery.no_new_sets`
  event, not `failed`.
- Turn it off with `DISCOVERY_WEEKLY_REFRESH=off` in the web app's environment.

### New sets inbox (web app)

Signed-in users get a quiet **New sets** entry in the profile menu, with an unread count, that
opens `/new-sets` (`apps/web/components/archive/new-sets-inbox.tsx`).

- The feed lists public sets added in the last 12 weeks, grouped by week (Monday start,
  New York time) and then by artist, with one card stack per artist.
- A set is unread when it was added in the last `NEW_SETS_UNREAD_WINDOW_DAYS` days (default 28)
  and the user hasn't marked it read. Unread cards carry a lime dot in the top right.
- Each artist's stack is a 3D card stack: the front card covers the ones behind, which show
  only their top edges. The stack loops: swiping up or pulling down both move to the next
  card, at any time, with no switch (the touch handling is shared with the artist page Set
  Atlas through `use-atlas-stack-touch.ts`). A counter under a stack of two or more ("2 of 5")
  shows where the front card is and goes back to 1 after the last card.
- Swiping the front card right past 84px marks it read and sends it to the back of the stack;
  letting go sooner springs it back. While an unread card is dragged, a lime line with a round
  check rides its left edge, so the card underneath stays in view, and the check fills lime
  once letting go will mark the set read. A read card shows no cue; its swipe only moves it to
  the back. Tapping the front card opens the set.
- Each artist row has **Mark read** beside its unread count, which clears that artist's unread
  sets; **Mark all read** at the top clears every unread set in the feed.
- Read state lives in `app.user_set_reads` (one row per user and set, migration
  `0032_user_set_reads`), written by `PUT /api/archive/set-reads` and read with
  `GET /api/archive/set-reads` for the menu count.

## Utility Scripts

### backfill_html.py
Regenerate HTML files from existing JSON outputs (useful after HTML changes, or for sets processed before HTML output was added):

```bash
python backfill_html.py                 # Regenerate all outputs
python backfill_html.py "Jay Tripwire"  # Regenerate one artist by name
python backfill_html.py --dry-run       # Preview without writing
```

### backfill_enrichment.py
Re-enrich existing JSON outputs with metadata from Spotify, ReccoBeats, and Discogs (useful after adding new API credentials or when enrichment sources have been updated):

```bash
python backfill_enrichment.py                           # Re-enrich all outputs
python backfill_enrichment.py "Jay Tripwire"            # Re-enrich one artist
python backfill_enrichment.py --dry-run                  # Preview without writing
python backfill_enrichment.py --set-artist-profiles-only # Only backfill set-level artist profile metadata
```

### master_summary.py
Generate a master summary page (`output/index.html`) across all artists. Called automatically after each artist/curated run, but can also be run manually:

```bash
python master_summary.py                # Generate output/index.html
```

### Web application and deployment

The Next.js app in `apps/web` renders the archive from normalized Neon data. Local `output/` JSON and HTML remain CLI artifacts; regenerating them does not publish database-backed web pages. The former `archive:stage` package script is no longer present. Imports and backfills need a separately reviewed data/cache update.

Use Node 24.x (`.nvmrc` pins 24.15.0) and pnpm 10.8.0. Vercel's project default still reports 20.x, but package engines override it to 24.x; verify the build log rather than relying on the default setting. Use the existing Vercel project rooted at `apps/web`, not the repository-root deployment wrappers.

Production deploys on its own: a push to `remote-deployment` that changes the web app runs `.github/workflows/deploy-web.yml`, which first runs the shared-recognition-tests suite and deploys only if it passes. It signs in to Vercel through GitHub (no stored token) and deploys that commit to https://dj-setlist-generator.vercel.app. Vercel's own Git integration no longer works for this repository; see [How Production deploys](DEPLOYMENT.md#how-production-deploys-since-2026-12-13).

#### Link previews

Shared links unfurl as a 1200x630 PNG card in iMessage, Slack and social apps.

- **Set pages** (`/sets/<slug>`): the card shows the image from the top of the set page (`heroImageUrl`, else the set thumbnail) beside the set title, its artists, the number of identified tracks and the set length. The description tag reads like "Setlist for Baby Rollen, Wilba's set: 18 tracks identified, 1:58:00 set."
- **Artist pages** (`/artists/<slug>`): the artist photo with the artist name, top genres, and set and track counts.
- **Everything else**: the site card at `/social-card.png`.

The cards are drawn by `app/sets/[slug]/opengraph-image.tsx`, `app/artists/[slug]/opengraph-image.tsx` (each with a matching `twitter-image.tsx`) and `app/social-card.png/route.tsx`, using `lib/social-card/`. Fonts are embedded in `lib/social-card/font-data.ts`. If artwork can't be downloaded within 4 seconds, or is a format the renderer can't draw (WebP, SVG), the card shows the SS mark instead. YouTube thumbnails use the bar-free `maxresdefault.jpg` where it exists, otherwise `hqdefault.jpg` with its black bars cropped off. The old `public/set-signal-social-card.svg` is no longer used for previews, because iMessage and most apps don't show SVG preview images. Apps cache previews, so a link shared before a change may keep its old card.

[DEPLOYMENT.md](DEPLOYMENT.md) records the Production and Preview branch/database map, completed media and OAuth checks, remaining test gaps, and the validation, reviewed production release, and rollback checklists. Preview workers run their development Git ref without merging into Production. Web rollback, worker rollback and database recovery are separate operations.

## Internals

### Core Algorithm (setlist_builder.py)
The setlist building uses a clustering approach:
- Groups all detections of the same track (by `artist|title|shazam_id`)
- Suppresses clustered matches found in `false_positive_rules.json` before overlap resolution
- Resolves temporal overlaps using scoring: `detection_count * 10.0 + density * 20.0` (span excluded to prevent scattered detections from winning)
- Filters noise based on detection count and density thresholds
- Adds "Unknown Track" entries for unrecognized gaps (configurable via `MIN_UNKNOWN_GAP_SIZE`)

Known false positives are only filtered during setlist building. Checkpoints remain raw and still store the original Shazam recognitions for resume/debug workflows.

### Checkpoint System (checkpoint_manager.py)
Saves progress during long recognition runs. Checkpoints stored in `checkpoints/<mix_name>/`. Valid stages: `downloaded` → `recognizing` (updated after each batch) → `recognized` → `completed`.

### Discovery cache

Discovery results are cached in `checkpoints/<artist>/discovery.json` during processing and cleaned up afterwards (`CLEANUP_CHECKPOINTS`).

### Working and output folders

**URL mode** (`python main.py "https://..."`)
- `assets/<mix_name>/` - Downloaded audio (segment files are transient; deleted after each batch)
- `checkpoints/<mix_name>/` - Crash recovery state
- `output/<mix_name>/` - Final JSON, Markdown, and HTML output

**Artist mode** (`python main.py "DJ Name"`) and **curated mode** (`--artist` + `--sets`) - everything nested under artist:
- `assets/<artist_name>/<mix_name>/` - Downloaded audio (segment files are transient)
- `checkpoints/<artist_name>/discovery.json` - Cached discovery results (cleaned up after processing; discovery mode only)
- `checkpoints/<artist_name>/<mix_name>/` - Per-set crash recovery state
- `output/<artist_name>/artist_summary.md` - Aggregate analysis across all sets
- `output/<artist_name>/artist_summary.json` - Machine-readable aggregate data
- `output/<artist_name>/artist_summary.html` - Interactive HTML artist summary page
- `output/<artist_name>/<mix_name>/` - Per-set JSON, Markdown, and HTML output

**Master summary:**
- `output/index.html` - Overview page across all artists (auto-generated after each artist/curated run)

## File Structure

The tree below covers the Python worker, which downloads, recognizes and enriches sets and runs in GitHub Actions (`.github/workflows/process-set.yml`). The rest of the repo:

- `apps/web/`: the Next.js app on Vercel (catalogue, jobs, inbox, internal API).
- `drizzle/`: database migrations for Neon Postgres, shared by the web app and the worker.
- `scripts/`: checks, regression tests and database tools.

    setlist-generator/
    ├── .env.example               # Template configuration (copy to .env)
    ├── .env                      # Your configuration (git-ignored)
    ├── requirements.txt          # Python dependencies
    ├── README.md                 # This file
    ├── main.py                   # Main entry point
    ├── config.py                 # Configuration management
    ├── checkpoint_manager.py     # Crash recovery system
    ├── audio_downloader.py       # Download audio from YouTube/SoundCloud
    ├── audio_segmenter.py        # FFmpeg-based segment extraction (streaming)
    ├── track_recognizer.py       # Shazam recognition with streaming batch pipeline
    ├── setlist_builder.py        # Build setlist from recognitions
    ├── metadata_enricher.py      # Fetch Spotify/YouTube/Discogs links
    ├── output_formatter.py       # Generate JSON and Markdown outputs
    ├── explorer_formatter.py     # Generate explorer master index HTML
    ├── artist_explorer_formatter.py # Generate explorer artist-level detail HTML
    ├── set_explorer_formatter.py # Generate explorer set-level detail HTML
    ├── detail_explorer_common.py # Shared CSS and utilities for explorer views
    ├── detail_explorer_theme.py  # Theme definitions for explorer UI
    ├── spotify_playlist_creator.py # Create Spotify playlist from setlist
    ├── dj_set_discovery.py       # Discover DJ sets via yt-dlp search
    ├── artist_summary.py         # Generate artist-level summary across all sets
    ├── master_summary.py         # Generate master index page across all artists
    ├── notifier.py               # Push notifications via ntfy.sh
    ├── backfill_html.py          # Regenerate HTML from existing JSON outputs
    ├── backfill_enrichment.py    # Re-enrich JSON outputs with metadata
    ├── assets/                   # Downloaded audio (segment files are transient)
    ├── checkpoints/              # Crash recovery checkpoints
    └── output/                   # Generated setlists and summaries
        ├── index.html            # Master summary across all artists
        ├── <artist_name>/        # Artist-level directory (discovery/curated modes)
        │   ├── artist_summary.*  # Aggregate analysis (md, json, html)
        │   └── <mix_name>/       # Per-set output (json, md, html)
        └── <mix_name>/           # Per-set output (URL mode, no artist)
