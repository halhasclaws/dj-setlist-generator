# Deployment, Preview validation, and recovery

This is the operational runbook for the `halhasclaws/dj-setlist-generator` repository (the working copy since GitHub disabled `russell-algeo/dj-setlist-generator` on 2026-11-20) and Vercel project `dj-setlist-generator`. Read `AGENTS.md` before changing source or committing. This document is not authorization to deploy, change access, migrate data, or incur charges. Use the current task's authorization and applicable confirmation rules.

## How Production deploys (since 2026-12-13)

Every push to `remote-deployment` that touches the web app deploys Production on its own through `.github/workflows/deploy-web.yml`. The workflow runs on pushes that change `apps/web/**`, `drizzle/**`, the root package/lockfile/workspace files, `.nvmrc` or the workflow itself, and can also be started by hand (`workflow_dispatch`). Since 2026-12-21 it first runs the `shared-recognition-tests` suite as its `tests` job (Russell asked for deploys to depend on tests), and the `deploy` job needs it, so a failing test stops the Production deploy.

- Why a workflow: the Vercel project's Git integration is still tied to the disabled `russell-algeo` repository, and Vercel will not Git-connect the `halhasclaws` repository from the project owner's login. From 2026-11-19 to 2026-12-13 nothing deployed on push; every Production deploy was manual.
- Sign-in: Vercel CLI OIDC (`vercel/authenticate-cli-action`). No Vercel token is stored in GitHub. One Vercel OIDC policy (`setlist-deploy-web`) trusts only issuer `https://token.actions.githubusercontent.com`, audience `https://github.com/halhasclaws`, repository `halhasclaws/dj-setlist-generator`, ref `refs/heads/remote-deployment` and this workflow file, for the `deploy` command on this project only. Russell approved this policy on 2026-12-13. Do not widen it.
- What it uploads: a `git archive` copy of the pushed commit (no `.git`), deployed from the repository root so Vercel's `apps/web` root directory and the shared `drizzle/` folder are both included. The archive avoids the Hobby block on deploys whose latest commit author is not the project owner.
- Checking a deploy: the deploy-web run on GitHub Actions prints the commit and deployment URL in its log and run summary. On Vercel these show as source `cli`. First automatic deploy: push of `56619676` on 2026-12-13, run 49156706800, deployment `dpl_CJ15oDKziJvmMYt3TWpep47xRTh9`, READY and aliased to Production with no manual step.
- Manual deploys are still possible from Hal with the signed-in CLI, but are only needed if the workflow is broken.

## Git workflow and retained protections

On 2026-11-11 UTC, Russell approved removing the mandatory PR and approving-review requirement. The default-branch ruleset remains active and still blocks force pushes and branch deletion. Authorized direct, non-forced pushes are allowed; PRs and GitHub reviews are optional. Since 2026-12-02, releases follow "Deployment and approvals" at the end of this file: agents may push to `remote-deployment` and let it deploy without asking, then tell Russell what was pushed; force pushes, Production data changes and anything that costs money still need his yes. Since 2026-12-21 the deploy also waits for the test suite (see "How Production deploys").

## Permanent Preview branch migration

Russell requested `preview` as the permanent development branch on 2026-11-09. Agents develop and test there, then integrate tested changes into the current main/Production branch, `remote-deployment`, through an authorized non-forced push or an optional PR. Keep `preview` after merges. Do not create a branch named `main` or rename Production as part of this change. The [README workflow](README.md#development-and-release-workflow) is the intended ongoing process.

**Migration baseline, observed 2026-11-09 before cutover:**

- Production/mainline: `remote-deployment` at `57734820de733a76a032846538979b679a4edd02` (PR #30), READY deployment `dpl_93FnGkVUC8DukJ5Tyzjy76umfWEE`.
- Reviewed repair candidate: open draft [PR #31](https://github.com/russell-algeo/dj-setlist-generator/pull/31), head `be84b9b755b39ed43bae6b3e38cd39c22d21d9e2`; its separate Vercel Preview build `dpl_AVnxwiEqQpw3K5TXsmMwdZMTvuAg` is READY. It is not the stable Preview alias or a Production release.
- Existing Preview worker ref: `codex/preview-worker-isolation` at `6e522e9c55547334b77a8cf0e681ac5cc3b6ea6f`. The Preview-scoped `GITHUB_WORKFLOW_REF` still names this branch, with no branch-specific override. `APP_ENVIRONMENT=preview` resolves to the development worker target.
- Stable Preview alias: `dj-setlist-generator-listened-preview.vercel.app`, still on `dpl_HLExpWtjnfwAc8X68QwwrfoS8iJH`, source `76c5e994e7b044e8e0f7b3a4d42f1c9d901df509`. It is a deployment alias, not an automatically advancing branch domain.
- The remote `preview` ref now exists at the reviewed PR #31 head `be84b9b755b39ed43bae6b3e38cd39c22d21d9e2`; no existing ref was overwritten. At this baseline, routing, trust and stable-alias cutover were pending. Branch creation alone is not migration completion. Recheck the live configuration and release evidence rather than treating these historical deployment IDs as the latest state.

### Ordered cutover acceptance checklist

- Recheck PR #31, all relevant branch heads, active/queued workflows and development submissions. Preserve concurrent edits and account for in-flight callbacks; an old empty-queue observation is not a lock.
- Confirm the exact candidate commit and create/update `preview` without force or overwriting existing work. Keep `codex/preview-worker-isolation` available through the transition. Do not merge PR #31 or change Production merely to establish Preview.
- Obtain the required per-action approval before adding or materially changing persistent Vercel OIDC access. The intended additional rules are Preview-only, issuer `https://token.actions.githubusercontent.com`, audience `https://github.com/russell-algeo`, repository `russell-algeo/dj-setlist-generator`, branch `preview`, and only workflow names `process-set`, `discover-artist`, and `scheduler`. Preserve existing protection and old rules while jobs drain; do not wildcard the branch, repository, workflow or environment.
- With the applicable deployment/configuration approval, set only Preview `GITHUB_WORKFLOW_REF=preview`. Keep the development database, callback secret, OAuth clients/redirects and stable origin unchanged. The new workflow ref must include PR #31's `dispatch_generation` input before the updated dispatcher sends it.
- Build the exact `preview` commit with Preview configuration after the ref change. Environment edits do not alter old immutable deployments. Verify READY state, source SHA and development routing before assigning the stable Preview alias to that deployment.
- Run the approved bounded callback/cancellation test through the stable application. Verify the worker `headSha` matches the web deployment, the target is development, callbacks succeed, cancelled work does not publish, and queue/final state reconcile. No additional Spotify playlist creation is included without its own specific approval.
- Record the verified branch, ref, trust, alias and test evidence in the release record and the existing Vault note. Only then mark migration complete. Remove obsolete branch/trust entries only with their own applicable authorization and after no deployment or job depends on them.

The new trust permits the named GitHub workflows on `preview` to pass protected Preview access checks; the application still requires its internal development secret. It must not grant access to Production or replace the application's authentication. Keep the old verified ref/alias available for a controlled rollback until the transition is proven.

## Historical release state and evidence

The following dated material predates the current state above. Keep its exact source/test attribution; statements that the PR #30 worker patch was not yet in Production describe that earlier checkpoint, not the current release. The cutover checklist is a reusable acceptance procedure; dated execution results belong in the release evidence and the existing project Vault note.

Branch heads and Vercel aliases were rechecked on **2026-11-08 UTC**. Tests below were performed on **2026-11-07 UTC**. Recheck live state before another release; these identifiers are a recovery reference, not a moving "latest" pointer.

| Environment | Source | Vercel deployment | Result |
| --- | --- | --- | --- |
| Production | `remote-deployment`, `faaedec434c0854fda7fa0f5dfb4a1cb67efecae` | `dpl_A9rsRehPLkzvk8kRuMX65YTwFuvq` | READY; reviewed PR #28, matching fixes, manual listened markers and database-specific archive caches already released |
| Preview | `codex/preview-worker-isolation`, `76c5e994e7b044e8e0f7b3a4d42f1c9d901df509` | `dpl_HLExpWtjnfwAc8X68QwwrfoS8iJH` | READY; development worker safeguards and protected callbacks verified |

- [Production](https://dj-setlist-generator.vercel.app)
- [Stable Preview](https://dj-setlist-generator-listened-preview.vercel.app)
- [Completed Preview workflow](https://github.com/russell-algeo/dj-setlist-generator/actions/runs/42421827559)
- [Preview submission](https://dj-setlist-generator-listened-preview.vercel.app/submissions/854fa1d8-c8f9-4226-8cf1-69cdae2a029d)
- [Published Preview result](https://dj-setlist-generator-listened-preview.vercel.app/sets/never-be-like-you-feat-kai-28202150)

**The Preview worker patch is not released to Production.** Its implementation is on the Preview branch above. A copy of this runbook on the production branch describes that candidate; it does not imply that `worker/isolation.py`, the new callback helper, or workflow guards are present in the production source yet.

| Verification | Observed result and limit |
| --- | --- |
| Worker tests at `76c5e99` | 104 Python tests passed, including 12 callback and 7 database-isolation tests; actionlint 1.7.12 passed for all three workflows with external shellcheck/pyflakes disabled; diff check passed |
| Released PR #28 | 103 web tests, 85 Python tests, TypeScript, production build and lint passed (four existing lint warnings); these are prior release results, not a new web-suite run on every later SHA |
| Preview process-set E2E | Normal app intake, anonymous SoundCloud download, bootstrap, one recognition slot, publish and finalize succeeded at the exact Preview SHA; final protected callback HTTP 200 |
| Recognition quality | 235-second source, 15 segment results, 9 recognized, 6 Shazam rate-limit failures; one expected Flume track published. Pipeline success is not 100% segment recognition |
| Persistence and browser | Development submission/run completed, one archive entry persisted, result survived reload, queue drained to zero; playlist creation was false; Production cookie preparation/persistence skipped |
| Google authentication | Real Preview sign-in, repeated sign-in and authenticated reload passed |
| Spotify authentication | User completed existing-account login; returned Preview session displayed Connected before and after reload. Read-only counts verified one Spotify account with refresh token, one active encrypted connection and an active session joined to it; no token values read |
| Not yet live-tested for the worker patch | Artist discovery, manual development scheduler, forced failure/cancellation finalization, long-running token renewal, anonymous YouTube processing, multiple simultaneous sets/slots, Spotify playlist writes, production worker execution, and rollback drill |

### Worker promotion checks (2026-11-08)

Candidate `b6e1070` was tested against production source `93c9c3e` (the documentation-only PR #29 merge). The worker source has not yet been released. Local checks passed: 109 Python tests, 110 web tests, TypeScript, actionlint (external shellcheck/pyflakes disabled), and lint with the same four existing warnings. The candidate Vercel build is READY (`dpl_24qwo4yumTV3SSnKH6MsXo3PhrCy`).

Three bounded development workflows ran at that exact candidate SHA using the existing protected Preview callback and unchanged web application code:

- Scheduler [42489963821](https://github.com/russell-algeo/dj-setlist-generator/actions/runs/42489963821): success, callback HTTP 200, initially empty queue.
- Discovery failure [42489991475](https://github.com/russell-algeo/dj-setlist-generator/actions/runs/42489991475): intentionally invalid test submission (missing artist name), expected workflow failure, finalizer HTTP 200, persisted failed submission. No provider search or media run was triggered.
- Cancellation [42489993425](https://github.com/russell-algeo/dj-setlist-generator/actions/runs/42489993425): cancelled during bootstrap setup; finalizer succeeded, isolated submission/run persisted cancelled, no published set and no retry. The development queue returned to zero active submissions/runs.

Successful discovery orchestration, empty results, provider failure, deduplication, recovery ordering, retry limits and superseded finalization are covered by local tests with external providers/database calls stubbed. A fresh live successful artist search, stale-lease recovery with real concurrent jobs, cancellation during recognition/publish, long-running token renewal, multi-slot processing and production execution of the candidate remain unverified. The earlier live process-set success remains evidence for `76c5e99`, not a claim that every later source SHA was media-tested.

Rollout constraint: no schema, secret, callback payload or production endpoint changes are proposed. Existing jobs keep their checked-out source. The new concurrency-group format will not cancel older-format workflows, so drain affected runs before merging and never redispatch an existing run during the transition. Recheck both active/queued Actions and application queue state immediately before merge; an earlier empty-queue observation is not a release lock. Independent PR review was required for this historical rollout; use the current Git workflow and separate release approvals above for new changes. This section supersedes only the corresponding scheduler/failure/cancellation gaps in the historical table above.

Local sanitized evidence on Hal is in `/Users/hal/Documents/Codex/2026-11-06/task-3/live-check/`: `preview-worker-completion.json`, `preview-e2e-github-result.json`, `preview-e2e-current.json`, `preview-e2e-callback-log.txt`, `preview-media-completed.png`, `preview-spotify-completion.json`, and `preview-spotify-connected.png`. These are local audit artifacts, not files expected in a fresh clone. Do not commit credentials, browser sessions, downloaded media, or raw diagnostic logs.

## Architecture and target environment map

Vercel runs the Next.js control plane; GitHub Actions runs media work; Neon stores application, authentication and operation state. Production and Preview share one repository and existing Actions dispatch control. They have separate database branches and callback credentials.

| Component | Production | Preview / development |
| --- | --- | --- |
| Web and dispatched worker ref | `remote-deployment` | `preview`; see the migration baseline above for the previous worker ref |
| `APP_BASE_URL` | `https://dj-setlist-generator.vercel.app` | `https://dj-setlist-generator-listened-preview.vercel.app` |
| App dispatch target | `APP_ENVIRONMENT=production` | Current `APP_ENVIRONMENT=preview` resolves to `deployment_target=development` |
| Neon project/database | `late-haze-65748644` / `neondb` | Same project/database name, independent branch |
| Neon branch | `production`, `br-blue-field-a412pexb` | `development`, `br-flat-cake-a4nsqzd6` |
| Direct endpoint | `ep-rough-dust-a4q90lxc.us-east-1.aws.neon.tech` | `ep-autumn-bar-a4f9xp8v.us-east-1.aws.neon.tech` |
| Roles (app / worker / migrations) | `set_list_app` / `set_list_worker` / `set_list_migrator` | `set_list_dev_app` / `set_list_dev_worker` / `set_list_dev_migrator` |
| GitHub database and URL secrets | `PRODUCTION_DATABASE_URL_*`, `PRODUCTION_APP_BASE_URL` | `DEVELOPMENT_DATABASE_URL_*`, `DEVELOPMENT_APP_BASE_URL` |
| GitHub callback secret | `INTERNAL_WORKER_SHARED_SECRET` | `DEVELOPMENT_INTERNAL_WORKER_SHARED_SECRET` |
| Vercel callback variable | `INTERNAL_WORKER_SHARED_SECRET` in Production | Same variable name in Preview, different development value |
| OAuth clients / metadata providers | Existing Google and Spotify clients; Spotify/Discogs provider credentials | Shared clients/providers, separate callback URLs and development auth records |
| Scheduler | Default-branch cron hourly at :17, production target; GitHub fires it only every few hours, accepted as a backstop (README, Scheduler timing) | No unattended Preview cron; manual development check only |

`*_DATABASE_URL_*` above denotes the existing `POOLED`, `DIRECT`, and `MIGRATIONS` names. Vercel uses `DATABASE_URL`, `DATABASE_URL_DIRECT`, and `DATABASE_URL_MIGRATIONS` in each target environment. The web app uses the app role; Actions runtime uses only the direct worker role; migration credentials are for explicitly planned maintenance. Pooled endpoints append `-pooler` to the endpoint name. The development worker guard intentionally accepts the direct host only.

**Worker connections (`worker/db.py`).** Each store call opens its own short autocommit connection. The connect step is bounded (`connect_timeout` 10 s) and idle sockets are probed with TCP keepalives (30 s idle, 10 s interval, 3 probes), so a dropped or hung Neon connection fails within about a minute instead of leaving a recognition lane silent until the job times out. Only the connect step is retried (3 attempts, 2 s then 4 s apart); a statement is never re-run, because a lost reply can hide a committed write. The parameters are passed to the driver, not added to the URL, so the development guard's URL check is unchanged. When a store transaction fails, the lane logs `shared_storage_error: <class> sqlstate=<code>`, and a failed process-set phase exits with `Worker phase failed: <class>(<code>)`. Neither prints driver messages, which can carry SQL values or URLs.

The branch names were changed without moving live data. Development is the historical root and production its independently writable child; neither branch name nor lineage is permission to reset/copy data. Do not merge, reset, or replace Neon production as part of a source-code release. The former separate temporary Preview project was retired. Local web development currently uses real isolated Neon development credentials; PGlite was evaluated but is not integrated.

### Runtime and local setup

- Vercel root: **`apps/web`**, Next.js; repository package manager: **pnpm 10.8.0**.
- `.nvmrc`: **24.15.0**; root and web `package.json` engines: **24.x**.
- Vercel project Node setting: **24.x** (changed from the old 20.x default on 2026-12-17, approved by Russell, so it matches the engines pin; engines already made builds run 24.x). Inspect a build log if the effective runtime matters. See [Vercel Node version precedence](https://vercel.com/docs/functions/runtimes/node-js/node-js-versions).
- Media workflows use **Python 3.11** and install their phase-specific requirements. Deno/FFmpeg are prepared by the workflow.
- From the repository root, use the pinned runtime, `pnpm install --frozen-lockfile`, then `pnpm --filter web dev`. Use an ignored private local environment file containing development-only credentials; do not copy Production values into it. Confirm the resolved database target before writes.
- Production deploys run automatically from `deploy-web.yml` (see "How Production deploys" above). When a manual CLI deployment/linking is needed, verify the existing project/team first. Root `deploy:*` wrappers currently invoke Vercel from the repository root; do not use them as a shortcut. Do not copy another checkout's `.vercel` metadata or authorize a new CLI identity merely because the browser is already signed in.

Current `/sets`, `/artists`, and archive pages are rendered from normalized Neon rows and database-scoped caches. Local `output/` JSON/HTML is a separate CLI artifact, not automatically deployed. The old `archive:stage` package script is absent; do not follow the former static-HTML staging instructions. Imports/backfills are separately scoped data mutations and must include the relevant materialized-view/cache refresh.

## Submission and callback flow

1. An authenticated user submits through Preview UI or `POST /api/jobs`. A single hand-picked source uses `mode=curated_artist`, `artistName`, and `sourceUrls`; default `createPlaylist=false` avoids Spotify writes.
2. The app writes ownership, submission and set-run state to its Neon branch, then dispatches the existing workflow on `GITHUB_WORKFLOW_REF`. `APP_ENVIRONMENT` takes precedence over `VERCEL_ENV`; only `production` selects production secrets. Never leave Preview's ref unset: code falls back to `remote-deployment`.
3. GitHub checks out the dispatched commit and selects target-specific database, app URL and callback secret. A branch can move after the web build, so compare Vercel's source SHA with every workflow `headSha`; stop for drift rather than assuming matching branch names prove matching code.
4. Bootstrap checks routing, downloads public audio and creates recognition leases. Artifacts pass audio to recognition slots (one-day retention). Recognition persists segment results; publication enriches and sends the payload to the app.
5. Preview callbacks send both `x-internal-secret` and a newly minted `x-vercel-trusted-oidc-idp-token`. Vercel validates OIDC trust; the app validates its separate development secret. Publishing, revalidation, dispatch and finalization must all target the same Preview origin. Redirects are refused.
6. The app persists the archive result, refreshes the archive, and reconciles submission/run state. Inspect `/submissions/<id>`, then `/sets/<slug>` and reload. Workflow success alone is insufficient.

Direct `process-set.yml`/`discover-artist.yml` dispatch is not user intake: their IDs must already exist in the correct app database. Do not rerun historical development-target jobs from before the split; they originally used live data, but development secrets now point elsewhere. GitHub reruns preserve the original SHA/ref, not necessarily the historical external configuration ([GitHub rerun behavior](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs?tool=cli)). Recover through the correct app and reconcile the exact run IDs.

### Guards and shared trust

The Preview patch checks the exact development worker host, role, `neondb`, port and SSL settings, rejects connection overrides and production/migrator fallbacks, and checks the exact Preview callback origin before media work. Missing development callback credentials never select the production callback secret. `process-set` concurrency includes branch, deployment target and run UUID; discovery and scheduler do not gain such a group from this patch.

Development skips Production YouTube-cookie preparation and persistence. The persistence script also requires `WORKER_DEPLOYMENT_TARGET=production`. Do not import Production cookies to work around anonymous-provider rejection.

This is an accidental-misrouting defense, **not isolation from hostile workflow code**. Repository-scoped Production secrets remain available to trusted development code; shared Actions access can cancel production runs. Provider credentials, OAuth client revocation, quotas, runner/storage allowances and possible provider/IP throttling are shared. Keep the Free-only constraint, bounded work and short retention; verify current allowances before tests. Do not add paid services, bigger runners or overage.

### Existing protected Preview configuration

These three rules are already saved. Inspect and preserve them; do not add duplicates:

| Claim / destination | Value |
| --- | --- |
| Provider / issuer | GitHub Actions / `https://token.actions.githubusercontent.com` |
| Audience | `https://github.com/russell-algeo` |
| Repository | `russell-algeo/dj-setlist-generator` |
| Branch | `codex/preview-worker-isolation` |
| Workflow names (three separate rules) | `process-set`, `discover-artist`, `scheduler` — YAML `name`, not filenames |
| Vercel environment | Preview only |

Keep the existing project self-access rule and Vercel Authentication. Workflows default to `contents: read`. Only callback jobs (`publish`, `finalize`, `discover`, and `scheduler`) receive job-scoped `id-token: write`; bootstrap and recognition cannot mint OIDC tokens. Production callback jobs retain that job capability because permissions are static, but mint no token: their OIDC audience is empty and existing shared-secret authentication remains unchanged. No additional Vercel trust or provider grant is created by promoting this source. A new worker branch needs an explicitly scoped trust update before its callbacks will work; changing the web/ref alone is insufficient. New credentials/trust changes require their own applicable authorization.

The existing Google and Spotify clients have the exact stable-Preview destinations `/api/auth/callback/google` and `/api/auth/callback/spotify`. Both real sign-in flows and reload persistence passed. Do not create replacement clients or repeat redirect writes. Browser Vercel access, provider login and app login are separate sessions; an authenticated CLI/service callback does not prove an authenticated user flow. Preserve deployment protection and use existing authorized access; involve the user when provider login/consent is needed. Playlist creation remains a real external write and was not part of the completed test.

## Checklist: validate a new Preview candidate

- [ ] Record branch, exact commit/tree, diff, current production/Preview deployment IDs, environment mapping, database migration state and pending/active run IDs. Keep secret values out of the record. Freeze the candidate while testing.
- [ ] Review database/callback origin guards, secret selection, cookie conditions, concurrency and workflow permissions. Check current Free-plan/capacity constraints. Plan any schema changes separately and maintain backward compatibility with running workers.
- [ ] Run relevant local checks from the root in the configured environment:

  ```bash
  python3 -m unittest discover -s tests
  actionlint .github/workflows/process-set.yml .github/workflows/discover-artist.yml .github/workflows/scheduler.yml
  pnpm --filter web test
  pnpm --filter web exec tsc --noEmit
  pnpm --filter web lint
  pnpm --filter web build
  git diff --check
  ```

  Use the project's Python environment and requirements. Record actual results, versions and omitted checks; do not relabel the earlier actionlint run as including shellcheck/pyflakes. Build with development credentials only. Documentation-only edits need link/command/diff checks, not another media job.
- [ ] Within the approved deployment scope, build the exact branch with **Preview** configuration. Environment edits affect a new deployment, not an existing immutable one. Confirm READY/source SHA, then assign only the stable Preview alias. Preserve Production.
- [ ] Check Preview's database/role, `APP_BASE_URL`, `APP_ENVIRONMENT`, explicit `GITHUB_WORKFLOW_REF`, callback secret presence and exact trust. Verify access through Vercel protection, app Google/Spotify sign-in, and authenticated reload without printing tokens.
- [ ] Ensure the development queue is understood and empty for a one-job test. Submit one short anonymous public URL through normal app intake with playlist creation false and notifications off. Record submission/run IDs and duration. Capacity defaults are not a one-job guarantee: the web default is 10 active runs and slot selection is automatic. The completed 235-second test naturally selected one slot; verify actual slot/counts and use reviewed development-only limits if another source would exceed the intended budget.
- [ ] Confirm workflow `headSha` equals the frozen candidate, development routing, preflight success and skipped Production cookie steps. Follow bootstrap, recognition, publish, revalidation and finalize. Capture provider failures separately from pipeline state.
- [ ] Verify the resulting development rows, completed submission/run, final callback status, archive page and reload; ensure the queue drained. Record any external side effects and remove only explicitly disposable fixtures when cleanup is approved.
- [ ] Before releasing changes to those paths, add bounded discovery, development scheduler and controlled failure/cancellation tests. Exercise long-running renewal or multi-slot behavior when the change depends on it. These remain unverified by the initial process-set test; obtain an explicit risk decision if any required scenario is deferred.

## Checklist: release the reviewed source to Production

This promotes **source code and its compatible configuration**, not development data. Do not assign the Production alias directly to a development-backed build. Vercel's supported Preview-to-Production promotion rebuilds with Production variables; merely assigning an alias is not that operation ([Vercel promotion behavior](https://vercel.com/docs/deployments/promoting-a-deployment)). Prefer the repository's reviewed integration path below.

- [ ] Recheck live heads, rules and release authorization. `remote-deployment` permits authorized non-forced pushes without a mandatory PR or approving GitHub review; force-push and deletion protections remain. Review the final candidate, obtain the applicable release approval and resolve required checks. Do not bypass protections or treat removal of the PR gate as deployment approval.
- [ ] Rebase/merge against the current integration head and validate the resulting tree. If conflicts or source changes alter the tested candidate, rerun affected checks and Preview tests. Record the final merge SHA/tree and rollback baseline.
- [ ] Inventory active Production and development jobs. Agree a release window and compatibility plan. Do not rotate credentials/change DB or callback routing beneath active jobs. If the change requires stopping dispatch, use a reviewed reversible intake/dispatch pause; do not disable the shared workflows globally as a Preview-only measure.
- [ ] Review release triggers before merging: a merge can immediately build the Production web app, new workflow dispatches use the updated branch, and scheduled Actions execute the default-branch scheduler. These do not change atomically. Drain affected work or provide an explicit compatible rollout; do not merge first and investigate the gap later.
- [ ] Verify existing Production `APP_ENVIRONMENT=production`, app origin, production database roles and `GITHUB_WORKFLOW_REF=remote-deployment`. Keep its callback credential, endpoints, OAuth destinations and data unchanged for this worker patch. Stage any separately authorized migration against the correct branch/role with recovery evidence; never copy/reset Neon development into Production.
- [ ] Integrate the reviewed and tested source with a normal, non-forced push or an optional PR within the approved release window. Let the `deploy-web` workflow build that source with Production configuration; inspect the resulting READY deployment and Production alias. Do not deploy twice if the push-triggered build already succeeded. A controlled manual release must still use the reviewed source and Production environment.
- [ ] Verify deployment SHA/tree, app environment/database routing, existing archive/search/sign-in, manual listened mark/remove/reload and error logs. Run one approved bounded normal Production submission when worker behavior changed, check its workflow head/production target and all callbacks, then observe the scheduled production path. A read-only smoke check alone does not validate media work.
- [ ] Record results, remaining limitations, current source/deployment IDs and recovery owner in the release record/Vault. Resume any paused intake only after routing and callbacks are confirmed. Retain Preview separately; do not delete its branch or trust just because source was merged.

## Checklist: rollback and incident recovery

A Vercel rollback restores web deployment/configuration captured by that build. It does **not** revert Neon rows/migrations, GitHub branch workflow code, repository secrets, scheduled behavior or already-running jobs. Choose web, worker, configuration and data recovery independently, then verify them together.

### Preview

1. Stop new Preview intake and inventory pending/active development IDs. Disable only Preview dispatch using a reviewed mechanism. If using an empty Preview `GITHUB_DISPATCH_TOKEN`, build/serve a new Preview deployment for it to take effect; preserve callbacks so existing jobs can finish. Empty dispatch configuration can still leave claimed rows to reconcile, so it is not a complete queue pause. Do not revoke the shared GitHub token or disable shared workflows.
2. Drain current jobs, or cancel only the identified development jobs with explicit recovery handling. Preserve evidence and reconcile their database status through the app; do not leave leased/claimed rows silently stuck.
3. Select a previously verified **development-backed** deployment and compatible worker ref, or rebuild a corrected source with development configuration. Recheck SHA/ref, role/origin, callback credential and exact trust. The old PR #28 Preview and temporary holding builds predate this callback isolation; they are not proven worker rollback targets. Do not revive builds that captured the inherited cross-branch owner credential.
4. Restore only the Preview alias/configuration. Rebuild when environment changes are required. Keep the currently validated stable alias for callbacks until active jobs have drained; coordinate any alias change with their expected app behavior.
5. Remove newly added development-only secrets/trust only when specifically authorized and no job depends on them. Do not revoke shared providers or delete/reset the development branch as routine rollback. Verify a bounded recovery and drain state before reopening intake.

### Production

1. Record the incident and exact affected IDs; pause new work through an approved, scoped mechanism if necessary. Preserve live content and auth data.
2. For a web regression, choose the last compatible deployment that actually served Production and use Vercel's rollback operation. Inspect its captured database/app configuration and migration compatibility first. Do not use a Preview build as a substitute.
3. For a worker regression, restore reviewed good workflow/code on `remote-deployment` through a normal revert commit and non-forced push, or an optional PR, with the applicable recovery/release approval. A web rollback leaves the branch and cron unchanged. A separately authorized temporary dispatch-ref pin must reference verified production-capable code; it does not move the default-branch scheduled workflow. Account for both paths and active jobs.
4. Recover schema/content only from a separately reviewed backup/guarded rollback plan. Never reset Production from development or assume deploying old code reverses a migration. Restore secrets only through the approved credential process, without exposing values.
5. Check Production alias/source, database role and endpoint, dispatch ref, scheduler source, active-job outcomes, app behavior and callback status. Reconcile failed jobs through the Production app; do not rerun pre-split development-target jobs. Document deviations and the source/deployment now serving users.

### Stuck Production set runs (since 2026-12-20)

Before reconciling a stuck run by hand, check whether the automatic recovery in README "Stuck and failed Production sets: automatic recovery" applies: a run at `queued_recognition` with no workflow behind it is requeued by the finalizer, or by the scheduler once its heartbeat is 8 hours old. A run failed at stage `source_unavailable` is not stuck: its source can't be downloaded (offline livestream, age-restricted, copyright-blocked, private, removed, region-blocked); retrying it will fail the same way. Its `process-set` workflow run is green, with a "Source unavailable" notice on the run page. Expired in-flight attempts (`recognition_requires_reconciliation` with `in_flight: true`) still need the guarded manual steps in the vault note "DJ Setlist Generator" (Dec 15).

## Deployment authorization

This is Russell Algeo's personal project, and he is its only user (see `AGENTS.md`, "Deployment and approvals").

- Agents working for Russell may commit, merge and push to the deploy branch `remote-deployment` and let it deploy, without asking him first.
- After each push, tell Russell what was pushed: repo, branch, commit and a one-line summary. No approval is needed.
- Still ask Russell first before:
  - changing or deleting Production data, including database migrations on the Production Neon branch;
  - force-pushing or rewriting history;
  - anything that costs money.
- Vercel environment variables, aliases/domains, credentials, public posts and other account or security changes are not covered by this permission; ask first, as before.
- Do not use Vercel Cron for worker orchestration; GitHub Actions owns the 15-minute scheduler and long-running pipeline.
- Do not pull remote environment values into local files without explicit approval of the destination and secret-handling risk.

## Documentation maintenance

Keep this runbook and the README deployment pointers aligned on both release and Preview branches. Distinguish observed state, historical evidence and planned checks. A documentation push or PR can still trigger Vercel builds; review its base, diff and deployment effects before publishing or merging. Never turn a prior approval stored in a note into standing permission for a future change.
