# Hosted recognition

How a set gets processed on GitHub Actions, what happens when Shazam throttles it, and how a stuck run recovers. Read this before changing the worker or repairing a run. Commands to run the CLI are in the [README](../README.md).

This describes the `remote-deployment` branch. `preview` is behind it until the next merge: its recognize jobs stop after 90 minutes and have no throttle passes, and a WARP failure or a failed cookie save still fails a job there.

## The life of a run

```mermaid
flowchart TD
  app["Web app dispatches process-set.yml"] --> boot["Bootstrap: download audio, split the work into leases"]
  boot --> rec["Recognize: up to 12 lanes in parallel"]
  rec -->|all windows done| pub["Publish"]
  rec -->|deadline reached, windows missing| fin["Finalize"]
  pub --> fin
  fin -->|unfinished: requeue| app
  fin -->|finished: start queued sets| app
```

| Term | Meaning |
|---|---|
| Window | One audio segment sent to Shazam |
| Lease | A batch of windows claimed by one lane |
| Lane (or slot) | One recognize job, on its own GitHub runner with its own IP address |
| Run | One attempt to process a set; a row in `ops.set_runs` |

A continuation reuses the audio the first run prepared, from the Actions cache, and downloads it again only if it doesn't match.

At most `PROCESS_SET_MAX_ACTIVE_RUNS` runs (a web app setting, default 10) are active at once.

## When Shazam throttles

Shazam limits requests per IP address, so each lane handles its own limits (HTTP 429). A 429 delays only its own window and lane. It never delays the other lanes or parks the set.

On GitHub runners a throttled window is retried in passes:

1. The window gets up to 5 tries, 60 s apart plus up to 10 s at random. The lane's other request keeps going.
2. If it is still throttled, it goes back in the lane's queue, due again 60 s later, while the lane works through the rest of its batch.
3. A new pass gives it 5 more tries. There is no limit on the number of passes.
4. A pass that sends no request, because the run is paused or out of budget, ends the lane's work on that batch.

`process-set.yml` sets this with `THROTTLE_PASS_LADDER_SECONDS=60,60,60,60,60` and `THROTTLE_PASS_JITTER_SECONDS=10`. **Keep 60 s:** a 30 s trial was no faster. Longer waits rarely help either, and they let one window block a lane for hours.

With the ladder empty, which is the default and what Hal's retired local runner used, the wait doubles from 60 s up to 1 hour, with no limit on retries. In both cases a longer wait requested by Shazam (`Retry-After`) is respected.

**The only deadline is the job's.** A lane works for 5 h 40 min (`WORKFLOW_SECONDS`, set by `RECOGNITION_SESSION_SECONDS`), inside the job's 355-minute timeout and GitHub's 6-hour limit. A lane whose next wait would pass the deadline stops and keeps every finished window. After the last lane ends, `finalize` requeues the run and starts a fresh job. That job's waits start again at 60 s, because earlier runners' throttling isn't counted.

## What is never done

- A throttled window is never saved as a no-match. It stays unfinished.
- A request with an unknown outcome is never sent again.
- A database statement is never run twice, because a lost reply can hide a committed write.

Every attempt and response is recorded.

## Publishing

**Production: the last lane publishes.** GitHub runs at most 20 jobs at once for the whole account, and a new job waits behind every earlier one. A separate publish job could therefore wait a long time, so the lane that finishes last publishes on the runner it already holds:

1. After recognition, every lane runs `--phase claim-publish`. A single conditional update (`claim_inline_publish()`) lets exactly one lane through. It succeeds only if every lease is complete, the run is unpublished, not cancelled and still owned by this workflow, and no other lane has claimed it. The claim is stored in `source_metadata.inline_publish_claim`.
2. The winning lane installs the publish requirements and runs `--phase publish`. The Spotify and Discogs keys exist only in that step.
3. It then calls `/api/internal/dispatch-pending` to start queued sets, since publishing has just freed a slot.

A failure in any of these steps doesn't fail the lane. The separate `publish` job still runs after all lanes: it publishes if no lane did, and otherwise only repeats the bookkeeping. `finalize` also starts queued sets, so a failed call only delays the next set. A lane that starts after the set is already published stops cleanly.

**Preview uses the separate publish job only,** because its callbacks need a GitHub OIDC token that recognize jobs don't get.

Queued sets sitting next to free slots are usually waiting for a GitHub runner, not stuck.

**Clustering:** both publish steps use `CLUSTERING_PROFILE=offset_agreement` (`config.py`), which keeps a track when its detections agree on their position in the song. The CLI uses the count and density rules unless you set the same profile.

## Automatic recovery

| What goes wrong | What happens |
|---|---|
| A workflow ends without pausing its recognition | `finalize` requeues the run if no request is in flight. Finished windows are kept and claimed leases go back to pending. Each such retry counts toward a limit of 3 |
| The state is uncertain: a request in flight, `review_required`, or malformed state | Nothing automatic. The run waits for a person and records `set_run.recognition_requires_reconciliation` |
| A run has no workflow behind it | The scheduler requeues it once its heartbeat is 8 hours old and its state is clean, and records `set_run.requeued` with `recovery: orphaned_shared_run`. Hal's local runs (stage `local_*`) are left alone |
| Saving refreshed YouTube cookies fails | Ignored in both `process-set` and `discover-artist`; the next job refreshes them |
| The WARP proxy doesn't start during discovery | Each check times out after 20 s and the container is recreated once. If it still isn't healthy, discovery continues without WARP, using the cookies, and logs a warning. Calls from the job back to the app never use the proxy |
| After a discovery, the call that starts its queued sets doesn't reach the app | The discovery still succeeds and records `submission.dispatch_deferred`; the `finalize` step starts them anyway |
| The AI review can't run, or fails part way, for an admin's discovery | The discovery is held: nothing is queued and it ends `failed`, with a summary starting "Held: AI review unavailable" and a `submission.discovery.review_held` event that says why. The scheduler queues it again at its first run at least 3 hours later, on any day, with a `submission.review_held_retry` event. `DISCOVERY_REVIEW_REQUIRED=false` in the workflow's environment queues sets without the review instead |
| The source is gone for good | The set run fails once, at bootstrap, with stage `source_unavailable`. The GitHub workflow run still ends green: bootstrap exits cleanly with the output `source_unavailable=true`, recognition and publishing are skipped, and `finalize` starts the next work. So a red `process-set` run always means the pipeline itself failed |

**Gone for good** means yt-dlp said the video is private, removed, age-restricted, blocked by copyright or region, or an offline livestream with no recording, or that SoundCloud returned a 404 (deleted or private) or a geo restriction (`worker/source_availability.py`). The error summary starts "Source unavailable:" and a `set_run.source_unavailable` event is recorded. Bot checks, 403s, timeouts, a bare "Video unavailable" and "This content isn't available" are treated as temporary and retried. The job log's `Worker phase failed:` line names the error, yt-dlp's reason and the line of code. For 30 days, discovery and the weekly refresh skip a source that failed this way. Then they try it once more.

Fixing a run by hand: [Stuck Production set runs](../DEPLOYMENT.md#stuck-production-set-runs).

## Scheduler

`scheduler.yml` calls `/api/internal/scheduler`, which recovers stale leases and runs, deletes expired operations data, starts the weekly artist refresh and starts queued work.

It is a backstop. The schedule is hourly at :17, but GitHub runs it only every few hours, and that is accepted. Publishing, finalizing and submitting a set all start queued work themselves. Only these wait for the scheduler: orphaned or stale runs, the retry of a held discovery outside the weekend window, cleanup, and work added directly to the database. Inside the window, the weekly refresh starts with the first scheduler run or the first of those other events, whichever comes first.

At most one scheduler run is active and one waiting per target. A run with nothing to do takes about 5 to 10 seconds. To run it now:

```bash
gh workflow run scheduler.yml -R halhasclaws/dj-setlist-generator -f deployment_target=production
```

## Weekly refresh of covered artists

The web app repeats discovery for artists it already covers, so new sets arrive without a manual submission (`apps/web/lib/jobs/weekly-refresh.ts`).

**When.** From Friday 10 AM to Saturday 11:59 PM Pacific, so the sets are published before the Saturday morning brief. It opens on Friday morning because GitHub can run the scheduler up to 10 hours late. The scheduler isn't the only trigger: whenever a set publishes or finishes, a discovery ends or someone submits a set, the next artists are queued too. A discovery takes 3 to 4 minutes, two run at a time, and about 10 sets an hour get published. So a batch that starts by 8 PM Friday finishes about 90 new sets by 6 AM Saturday.

**Which artists.** Those with at least one completed set from an earlier public discovery, whose latest discovery is more than 2 days old and that have none queued or running. The oldest go first. A discovery uses the name and aliases from the artist's latest one. It is requested by that one's requester if they are an admin, and otherwise by the first admin, so the AI review runs.

**What it finds.** Sources already completed for the artist are left out before the review, so only new sets are reviewed and stored. YouTube also gets a newest-first search for each name. A run that finds nothing new ends `completed`, with a `submission.discovery.no_new_sets` event.

Settings, in the web app's environment:

| Setting | Default | Does |
|---|---|---|
| `DISCOVERY_REFRESH_WINDOW` | `weekend` | `always` refreshes on any day instead, once an artist's latest discovery is older than `DISCOVERY_REFRESH_DAYS` |
| `DISCOVERY_REFRESH_DAYS` | 7 | Used only with `always` |
| `DISCOVERY_REFRESH_MAX_ACTIVE` | 2 | Public artist discoveries queued or running at once, manual ones included. Manual ones start at once, on any day |
| `DISCOVERY_WEEKLY_REFRESH` | `on` | `off` turns it off. It also stops the automatic retry of discoveries held because the AI review couldn't run |
| `DISCOVERY_REFRESH_MAX_STORED_WINDOWS` | 100000 | Storage guard for Neon's free 1 GB a branch. The refresh and held retries queue nothing while `ops.segment_hits` holds this many windows or more, and pick up again as the cleanup deletes them. Discoveries already queued still finish. `0` turns it off |
| `DISCOVERY_REFRESH_MONTHLY_WINDOWS` | 300000 | Monthly budget, in recognition windows, for Neon's free transfer. The refresh and held retries queue nothing once the windows of all set runs created this calendar month (UTC), manual ones included, reach it. They start again on the 1st. Manual submissions are never blocked. `0` turns the budget off |
| `DISCOVERY_REFRESH_TRANSFER_PAUSE_GB` | 4 | Pause on Neon's own transfer meter, in GB. The refresh and held retries queue nothing while this month's `data_transfer_bytes` (Neon API, read with `NEON_API_KEY` for project `NEON_PROJECT_ID`, kept 10 minutes) is at or over it, or when the reading fails. Without the key or project the pause is off and a warning is logged. Manual submissions are never blocked. `0` turns it off |

**Two Neon limits, three guards.** Neon's free plan limits transfer (5 GB a month, data the database sends) and storage (1 GB a branch; past it, inserts fail). Over 5 GB, Neon suspends the database and the whole site goes down until the next period. The monthly window budget and the transfer pause are for transfer: the budget counts the refresh's own work, the pause reads Neon's meter, which also counts the site, manual sets and anything else. The meter can lag by a few hours, so the pause sits 1 GB under the cap. The stored-window guard is for storage: Shazam results are most of the database (about 3.5 KB a window with indexes). The jobs-page polling fix helps transfer only.

**How long Shazam results are kept.** Only recognition, retries and publishing read a run's results (`ops.segment_hits`). The scheduler's cleanup (`ops.cleanup_expired_ops_data`) deletes a published run's results a day after it publishes, up to 100 runs a call, oldest first, and first copies the match counts onto the run (`source_metadata.segment_hit_rollup`) so the jobs page keeps them. Runs that never published (failed, cancelled, deduped) keep theirs for 7 days, and private runs keep theirs. The evidence guard lets a published run's results go after that day even though its retry deadline is later. On the busiest weekend so far (Dec 26-27, 2026, about 99,000 windows) this would have kept at most about 75,000 windows stored, under the 100,000 guard; the cleanup runs on the same scheduler tick just before the refresh check. A set that looks wrong later has no Shazam replies left to inspect and needs a re-run.

**Monthly budget.** A window costs about 7 to 8 KB of Neon transfer from start to publish, so 300,000 windows is about 2.4 GB of the free 5 GB, leaving room for the site and manual sets. A typical refresh week is a few thousand to a few tens of thousands of windows. The first catch-up weekend in December (Dec 26-27) was about 99,000.

**Checking published sets with the AI review:** the `review-archive` workflow, started by hand, runs the review over sets already in the archive and saves its verdicts as an artifact. It changes nothing. Removing a set it flags needs Russell's yes.

## YouTube access

`process-set` downloads directly from the runner, without a proxy, signed in as a burner YouTube account. Repository secrets:

- `YOUTUBE_COOKIES_B64`: the account's cookies, exported in Netscape format and Base64-encoded.
- `YOUTUBE_USER_AGENT`: the user agent of the browser they came from.
- `GH_PAT`: optional. A fine-grained token that can write repository secrets, so a successful run can save the refreshed cookies.

`discover-artist` goes through a WARP proxy instead. If YouTube starts blocking `process-set` as a bot, add WARP to its `bootstrap` job:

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

and route the bootstrap step through it:

```yaml
- name: Bootstrap set run
  env:
    HTTPS_PROXY: socks5h://localhost:9091
  run: python -m worker.jobs.process_set --phase bootstrap --set-run-id "${{ github.event.inputs.set_run_id }}"
```

## For people changing the worker

### Shared state and locking

Lanes coordinate through Postgres (`worker/jobs/shared_recognition.py`). Each window's reservation and response is a row in `ops.segment_hits`. The run's counters (`requests`, `throttle_requests`, `in_flight`, `in_flight_count`) are in `set_runs.source_metadata.shared_recognition`.

The rule is to hold the run row as briefly as possible, because up to 12 lanes share it:

| Step | Locks |
|---|---|
| `begin`, `prepared`, `pause` (rare) | The run row, for the whole transaction |
| `claim_lease`, `state`, `missing_indices`, `settle_lease` | Not the run row: a fenced read, which checks that this workflow still owns the run |
| `reserve`, `finish` | Their own lease and window, then the run row for one atomic `UPDATE` (`counter_sql`) that checks ownership and budget again. `reserve` inserts its window in the same statement |

Holding the run row longer brings back lock and statement timeouts, reported as `shared_storage_error`. The same code runs on Neon and on the local store of Hal's D06 runner, and needs no migration. That runner is retired; if it returns, use 10 lanes per set, because at 15 the Mac runs out of CPU and the timeouts come back.

**Keep the two budget checks equal.** `admit_sql()` (SQL) and `budget_reason()` (Python) both read `WORKFLOW_SECONDS` when called, because the D06 runner changes it after import. If they differ, the SQL refuses every request once the shorter limit passes, `refused()` finds no Python reason and raises `RecognitionFence(shared_owner_or_scope_changed)`, and every lane stops with `recognition_request_not_authorized`.

### Database connections and data transfer

Neon's Free plan allows 5 GB of transfer a month. It counts every byte the database sends, including about 5.8 KB for each new connection. To stay inside it:

- `worker.db.connect()` reuses one connection per thread (`ReusableConnection`). A nested call gets its own temporary connection. A connection idle for over 30 s is tested before reuse and replaced if dead. `WORKER_DB_REUSE=off` goes back to one connection per call.
- Lanes check for cancellation and ownership every `CANCEL_POLL_SECONDS` (default 30) with one small read, so a cancel stops a lane within one window or that interval.
- Reads fetch only what is used: the recognition state rather than the whole run row, and for publishing only the match list and ISRC (`list_segment_hits`).
- The jobs pages (`/submissions` and a submission's page) refresh every 5 s while work is running, but only while someone is using the page: after 5 minutes with no mouse, touch, key or focus they pause, and the next input resumes them. Hidden tabs never poll. The submission page reads only each run's slot count from `source_metadata`, not the whole field. Before this, a jobs page left open polled for a whole weekend batch (Dec 26-27, 2026), at about 50 KB a poll for the list and up to about 350 KB for a big submission's page.

**What a set costs** (measured Dec 27, 2026, real PostgreSQL behind a byte-counting relay, same call sequence as a lane, 1.6 Shazam attempts per window): the recognition store sends about 5.8 KB per window, and the publish read about 1 KB, so a typical 400-window set costs about 3 MB. Neon's meter can lag the work by hours, so measure a change over a whole batch, not one set.

Connecting times out after 10 s and is tried 3 times, 2 s then 4 s apart. Keepalives (after 30 s idle, every 10 s, 3 probes) make a dropped connection fail within about a minute instead of leaving a lane silent. These options go to the driver, not the URL, so the development guard's URL check is unaffected.

### Error messages

- `shared_storage_error: <class> sqlstate=<code>`: a store transaction failed.
- `recognition_request_not_authorized: <Class>(<code>)`: the store refused a request.
- `Worker phase failed: <class>(<code>)`: a `process-set` phase exited with an error.

They never include driver messages or free text, which can carry SQL values or URLs.

### Tests against real PostgreSQL

Any PostgreSQL build works, and pgcrypto is optional:

```bash
export RECOGNITION_TEST_PG_BIN=/path/to/postgres/bin
python scripts/test-recognition-locks-postgres.py        # lock timeouts, rollback, ownership
python scripts/test-recognition-contention-postgres.py   # 14 lanes on one run; CONTENTION_SLOTS/WINDOWS/LATENCY
```
