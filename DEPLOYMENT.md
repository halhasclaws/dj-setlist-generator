# Deployment, Preview and recovery

The runbook for deploying, testing and recovering the hosted app: the repository `halhasclaws/dj-setlist-generator` and the Vercel project `dj-setlist-generator`. Read `AGENTS.md` before changing source or committing. What agents may do without asking is under [Deployment authorization](#deployment-authorization); anything else needs approval in the current task.

GitHub disabled `russell-algeo/dj-setlist-generator`, so `halhasclaws` is the working copy.

| I want to... | Go to |
|---|---|
| Understand what deploys on a push | [How Production deploys](#how-production-deploys) |
| Put a commit on Preview | [Permanent Preview branch](#permanent-preview-branch) |
| Look up a branch, database, secret or address | [Environments](#environments) |
| Test a candidate | [Validate a new Preview candidate](#checklist-validate-a-new-preview-candidate) |
| Release | [Release to Production](#checklist-release-the-reviewed-source-to-production) |
| Undo something, or fix a stuck run | [Rollback and incident recovery](#checklist-rollback-and-incident-recovery) |

## Deployment authorization

This is Russell Algeo's personal project and he is its only user (`AGENTS.md`, "Deployment and approvals").

- **No approval needed:** agents working for Russell may commit, merge and push to `remote-deployment` and let it deploy. After each push, tell him the repo, branch, commit and a one-line summary.
- **Ask Russell first** before:
  - changing or deleting Production data, including migrations on the Production Neon branch;
  - force-pushing or rewriting history;
  - anything that costs money;
  - changing Vercel environment variables, aliases or domains, credentials, or other account or security settings, or posting publicly.
- Don't pull remote environment values into local files without explicit approval of where they go and the secret-handling risk.
- Don't use Vercel Cron to run the worker. GitHub Actions owns the scheduler and the long-running jobs.
- An approval recorded in a note is not standing permission for a later change.

## How Production deploys

```mermaid
flowchart LR
  push["Push to remote-deployment"] --> q{"Web app files changed?"}
  q -->|yes| tests["deploy-web.yml: tests"] -->|pass| dep["Vercel Production"]
  tests -->|fail| stop["No deploy"]
  q -->|no| none["No web deploy"]
  push --> worker["Worker and workflow code: live for the next run, without waiting for tests"]
```

`.github/workflows/deploy-web.yml` runs on pushes that change `apps/web/**`, `drizzle/**`, the root package, lockfile or workspace files, `.nvmrc`, or the workflow itself. Its `deploy` job needs the `shared-recognition-tests` suite to pass. You can also start it by hand (`workflow_dispatch`). A push that changes only root documentation doesn't deploy, but one that changes `apps/web/README.md` does.

- **Why a workflow:** Vercel's own Git integration is still tied to the disabled repository, and the project owner's login can't connect the `halhasclaws` one. Without the workflow, nothing deploys on a push.
- **Sign-in:** Vercel CLI OIDC (`vercel/authenticate-cli-action`), so no Vercel token is stored in GitHub. One policy, `setlist-deploy-web`, trusts only this workflow file on `refs/heads/remote-deployment` of `halhasclaws/dj-setlist-generator` (issuer `https://token.actions.githubusercontent.com`, audience `https://github.com/halhasclaws`), and only to run `deploy` on this project. Russell approved exactly this policy. Don't widen it.
- **What it uploads:** a `git archive` copy of the commit, from the repository root, so that both `apps/web` and `drizzle/` are included. A copy without `.git` avoids Vercel Hobby's block on deploys whose latest commit author isn't the project owner.
- **Checking a deploy:** the workflow run prints the commit and deployment URL in its log and summary. On Vercel these deployments show the source `cli`.
- **By hand:** only needed if the workflow is broken. Use the signed-in CLI on Hal, with the same `git archive` copy.

## Permanent Preview branch

`preview` is the permanent development branch. Work is tested there, then goes to `remote-deployment` with an authorized normal push or an optional pull request. Keep `preview` after merges, and don't create a branch named `main` or rename Production. The everyday steps are in the [README](README.md#development-and-release-workflow).

A push to `preview` runs tests but builds no Preview. Deploy the exact commit, then point both Preview addresses at it:

```bash
site=$(mktemp -d) && git archive <preview-sha> | tar -x -C "$site" && cd "$site"
export VERCEL_ORG_ID=team_7WP1WzvXd2jc0u8BVL9wfuOA VERCEL_PROJECT_ID=prj_kcX4JDQLVjc2yRbdmc43GTveMo11
url=$(vercel deploy --yes --scope "$VERCEL_ORG_ID" --meta commit=<preview-sha>)   # no --prod
vercel alias set "$url" dj-setlist-generator-git-preview-russell-algeos-projects.vercel.app --scope "$VERCEL_ORG_ID"
vercel alias set "$url" dj-setlist-generator-preview.vercel.app --scope "$VERCEL_ORG_ID"
```

Delete the temporary folder afterwards.

- The addresses are aliases and don't follow the branch by themselves. Check the live configuration rather than trusting a deployment ID written down earlier.
- Preview is behind Vercel Authentication, so plain `curl` gets a 302. Use `vercel curl <path> --deployment <url> --scope <team>`.
- After a release, bring `remote-deployment` back into `preview`: fast-forward when possible, otherwise a reviewed normal merge.

### Moving Preview to another branch or origin

Follow this order if Preview's branch, repository, address or trust rules ever change:

1. **Look first.** Check branch heads, active and queued workflows and development submissions. Keep concurrent edits and allow for callbacks still in flight; a queue that was empty earlier isn't a lock.
2. **Create or update the branch** at the exact commit, without force and without overwriting work. Keep the old branch until the move is done. Don't change Production just to set up Preview.
3. **Update the Vercel trust rules,** after getting approval for each change. Rules are Preview-only and name the exact issuer, audience, repository, branch and workflow (`process-set`, `discover-artist`, `scheduler`), with no wildcards. Keep the old rules and protection while jobs drain.
4. **Set Preview's `GITHUB_WORKFLOW_REF`,** with the applicable approval. Leave the development database, callback secret, OAuth clients and address alone unless the address is what moves. The new branch's workflows must accept every input the dispatcher sends, such as `dispatch_generation`, before the new dispatcher goes live.
5. **If the address moves,** set exactly the same value in all of these, and never accept two addresses to hide a mismatch:
   - Vercel Preview `APP_BASE_URL` and `NEXTAUTH_URL`;
   - the GitHub secret `DEVELOPMENT_APP_BASE_URL`;
   - every `WORKER_EXPECTED_PREVIEW_ORIGIN` in `.github/workflows/`;
   - `tests/test_worker_callbacks.py` and `tests/test_spotify_playlist_creator.py`.

   Add the new `/api/auth/callback/google` and `/api/auth/callback/spotify` redirects to the existing clients first.
6. **Build the exact commit after the settings change,** because existing deployments keep their old settings. Check that it is READY, its commit and its development routing, and only then assign the Preview alias.
7. **Run an approved, bounded callback and cancellation test.** The worker's `headSha` must match the web deployment, the target must be development, callbacks must succeed, cancelled work must not publish, and the queue must reconcile. Creating a Spotify playlist needs its own approval.
8. **Record the result in the vault note.** Remove the old branch or trust rules only with approval, and once nothing depends on them. Keep the old verified setup available for rollback until then.

Preview trust lets the named workflows through Vercel's protection. The app still checks its own development secret. The trust must never reach Production or replace the app's authentication.

If a change alters workflow concurrency groups, the new groups don't cancel workflows started under the old ones. Drain affected runs before merging, and don't redispatch an existing run during the change.

## Environments

Vercel runs the web app, GitHub Actions runs media work, and Neon stores application, sign-in and operations data. Production and Preview share one repository and one Actions account, but have separate database branches and callback secrets.

| | Production | Preview / development |
| --- | --- | --- |
| Address (`APP_BASE_URL`) | https://dj-setlist-generator.vercel.app | https://dj-setlist-generator-git-preview-russell-algeos-projects.vercel.app; a second alias, `https://dj-setlist-generator-preview.vercel.app`, is moved separately and can be on another deployment. Callbacks accept only the `git-preview` address |
| Web and worker branch | `remote-deployment` | `preview` |
| `APP_ENVIRONMENT` | `production` | `preview`, which selects `deployment_target=development` |
| Neon project / database | `late-haze-65748644` / `neondb` | the same names, on an independent branch |
| Neon branch | `production`, `br-blue-field-a412pexb` | `development`, `br-flat-cake-a4nsqzd6` |
| Direct endpoint | `ep-rough-dust-a4q90lxc.us-east-1.aws.neon.tech` | `ep-autumn-bar-a4f9xp8v.us-east-1.aws.neon.tech` |
| Roles (app / worker / migrations) | `set_list_app` / `set_list_worker` / `set_list_migrator` | `set_list_dev_app` / `set_list_dev_worker` / `set_list_dev_migrator` |
| GitHub secrets: database and address | `PRODUCTION_DATABASE_URL_*`, `PRODUCTION_APP_BASE_URL` | `DEVELOPMENT_DATABASE_URL_*`, `DEVELOPMENT_APP_BASE_URL` |
| GitHub secret: callbacks | `INTERNAL_WORKER_SHARED_SECRET` | `DEVELOPMENT_INTERNAL_WORKER_SHARED_SECRET` |
| Vercel variable: callbacks | `INTERNAL_WORKER_SHARED_SECRET` | the same name, with a different value |
| Sign-in and metadata providers | Google and Spotify clients; Spotify and Discogs keys | the same clients and keys, with separate callback URLs and sign-in records |
| Scheduler | hourly at :17, which GitHub runs only every few hours ([why that's fine](docs/recognition.md#scheduler)) | by hand only: `gh workflow run scheduler.yml -R halhasclaws/dj-setlist-generator --ref preview -f deployment_target=development` |

**Database access**

- `*_DATABASE_URL_*` stands for the `POOLED`, `DIRECT` and `MIGRATIONS` secrets. In Vercel they are `DATABASE_URL`, `DATABASE_URL_DIRECT` and `DATABASE_URL_MIGRATIONS`. Pooled endpoints add `-pooler` to the endpoint name.
- The web app uses the app role and GitHub Actions the direct worker role. Migration credentials are only for planned maintenance. The development guard accepts only the direct host.
- Production was branched from development but is independent. Never copy, merge, reset or replace Production data as part of a code release.
- How the worker connects: [docs/recognition.md](docs/recognition.md#database-connections-and-data-transfer).

**The retired Preview address.** On `remote-deployment`, the `process-set`, `discover-artist` and `scheduler` workflows and two test files still name `https://dj-setlist-generator-listened-preview.vercel.app` as the expected Preview origin, so development-target runs work only from `preview`. When merging either way, keep the `git-preview` origin on `preview`. The old site's Google and Spotify callbacks were removed on purpose: don't use it or restore them.

### Runtimes and local setup

- Web: Next.js, Vercel root `apps/web`, Node 24.x (`.nvmrc` pins 24.15.0; so do the Vercel project and `package.json`, as 24.x), pnpm 10.8.0. If the Node version matters, check the build log ([precedence](https://vercel.com/docs/functions/runtimes/node-js/node-js-versions)).
- Worker: Python 3.11 with a requirements file per phase. The workflows install Deno and FFmpeg.
- Local web app: `pnpm install --frozen-lockfile`, then `pnpm --filter web dev`, with an ignored environment file that holds development credentials only. It uses the real development database, so confirm the target before writing. PGlite is only for the test scripts.
- **Linking the CLI by hand:** verify the project and team first. Don't use the root `deploy:*` scripts, copy another checkout's `.vercel` folder, or authorize a new CLI identity just because the browser is signed in.
- `/sets`, `/artists` and archive pages come from Neon and its caches. Local `output/` files never deploy, and there is no `archive:stage` script. Imports and backfills are separate data changes and must refresh the affected materialized views and caches.

## Submission and callback flow

1. **Submit.** A signed-in user submits in the app or with `POST /api/jobs`. For one hand-picked source use `mode=curated_artist`, `artistName` and `sourceUrls`. `createPlaylist` defaults to false, which avoids Spotify writes.
2. **Dispatch.** The app records the submission in its Neon branch and starts the workflow on `GITHUB_WORKFLOW_REF`. `APP_ENVIRONMENT` takes precedence over `VERCEL_ENV`, and only `production` selects Production secrets. **Never leave Preview's ref unset:** the code falls back to `remote-deployment`.
3. **Select secrets.** GitHub checks out the commit and picks the target's database, address and callback secret. A branch can move after the web build, so compare Vercel's commit with each workflow's `headSha` and stop if they differ.
4. **Process.** Bootstrap checks routing, downloads the audio and creates leases. Audio reaches the recognition jobs as an artifact kept for one day. Publishing adds links and sends the result to the app.
5. **Call back.** Preview callbacks send `x-internal-secret` and a freshly made `x-vercel-trusted-oidc-idp-token`. Vercel checks the token and the app checks the secret. All callbacks must go to the same Preview address, and redirects are refused.
6. **Verify.** The app saves the set and refreshes the archive. Check `/submissions/<id>`, then `/sets/<slug>`, and reload. A successful workflow alone isn't proof.

Don't start `process-set.yml` or `discover-artist.yml` by hand to submit work, because their IDs must already exist in the right database. Don't rerun development-target jobs from before the database split: they used live data then, and the development secrets now point elsewhere. A GitHub rerun keeps the original commit but not the original configuration ([GitHub docs](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs?tool=cli)). Recover through the right app, using the exact run IDs.

A successful pipeline doesn't mean every segment was recognized. Record provider failures, such as Shazam rate limits, separately from the run's state.

### Guards against using the wrong environment

- Before media work, the worker checks the exact development host, role, database, port and SSL settings, and the Preview callback address. It rejects connection overrides and any fallback to Production or migration credentials.
- Missing development callback credentials never fall back to the Production secret.
- `process-set` concurrency is per branch, target and run. `scheduler` has one group per target on `remote-deployment`. `discover-artist` has none, so two dispatches for one submission can overlap.
- **Development never saves YouTube cookies.** It uses them in one case only: `process-set` bootstrap on `refs/heads/preview` with the development target. A challenge, invalidation or throttle there can affect Production too. Don't extend this to other branches or to discovery, and don't copy Production cookies elsewhere to get around a rejected download. The script that saves cookies also requires `WORKER_DEPLOYMENT_TARGET=production`.

**These guards prevent accidents. They don't isolate hostile code.** Trusted development code can still reach repository-wide Production secrets, and shared Actions access can cancel Production runs. Provider credentials, OAuth revocation, quotas, runner and storage allowances, and throttling by provider or IP address are shared. Keep to the free plans, bounded work and short retention; check current allowances before tests; and don't add paid services, bigger runners or overage.

### Vercel trust rules for Preview

Three rules are already saved. Keep them and don't add duplicates:

| Claim | Value |
| --- | --- |
| Provider / issuer | GitHub Actions / `https://token.actions.githubusercontent.com` |
| Audience | `https://github.com/halhasclaws` |
| Repository | `halhasclaws/dj-setlist-generator` |
| Ref | `refs/heads/preview` |
| Workflow (one rule each) | `process-set`, `discover-artist`, `scheduler`: the YAML `name`, not the filename |
| Vercel environment | Preview only |

- Vercel requires every claim in a rule to match. The dashboard's GitHub provider can't pick `halhasclaws`, so the rules are set through the API (`PATCH /v9/projects/{id}`, `trustedSources`).
- Also keep the project's self-access rule and Vercel Authentication.
- Workflows default to `contents: read`. Only the callback jobs (`publish`, `finalize`, `discover`, `scheduler`) can request OIDC tokens; bootstrap and recognition can't. In Production those jobs have the permission but make no token, because the audience is empty and the shared secret is used.
- A new worker branch needs its own trust rule before its callbacks work. New credentials or trust need approval.
- The Google and Spotify clients already have the Preview redirects `/api/auth/callback/google` and `/api/auth/callback/spotify`. Don't create replacement clients or add the redirects again.
- Vercel access, provider sign-in and app sign-in are three separate sessions. A working service callback doesn't prove that a user can sign in. Involve Russell when a provider asks for sign-in or consent.

## Checklist: validate a new Preview candidate

- [ ] **Record the baseline:** branch, commit, diff, current deployment IDs, environment map, migration state, and pending and active run IDs, without secret values. Freeze the candidate while testing.
- [ ] **Review the risky parts:** database and callback guards, secret selection, cookie conditions, concurrency and workflow permissions. Check free-plan limits. Plan schema changes separately and keep them compatible with running workers.
- [ ] **Run the local checks,** building with development credentials only:

  ```bash
  python3 -m unittest discover -s tests
  actionlint .github/workflows/process-set.yml .github/workflows/discover-artist.yml .github/workflows/scheduler.yml
  pnpm --filter web test
  pnpm --filter web exec tsc --noEmit
  pnpm --filter web lint
  pnpm --filter web build
  git diff --check
  ```

  On `remote-deployment`, `bash scripts/check.sh` runs the suite CI requires. `preview` doesn't have it; follow its `.github/workflows/shared-recognition-tests.yml` there. Use the project's Python environment. Record results, versions and anything skipped, including whether actionlint ran with shellcheck and pyflakes. Documentation-only edits need link, command and diff checks, not a media job.
- [ ] **Build the exact commit with Preview settings,** within the approved scope. Confirm READY and the commit, then assign only the Preview alias.
- [ ] **Check Preview's configuration:** database and role, `APP_BASE_URL`, `APP_ENVIRONMENT`, `GITHUB_WORKFLOW_REF`, callback secret and trust rules. Check access through Vercel protection, Google and Spotify sign-in, and a signed-in reload, without printing tokens.
- [ ] **Submit one short public link** through the app, with playlists and notifications off. First make sure the development queue is empty and understood. Record the IDs and duration. The defaults don't guarantee a one-job test: 10 runs can be active and lanes are chosen automatically (a 4-minute source gets one). Check the actual counts, and use reviewed development-only limits if a source would exceed the plan.
- [ ] **Follow the run** through bootstrap, recognition, publish, cache refresh and finalize. Its `headSha` must equal the candidate, routing must be development, and saving cookies must be skipped (preparing them does run on `preview`). Note provider failures separately.
- [ ] **Verify the result:** development rows, completed submission and run, final callback, the archive page after a reload, and an empty queue. Record side effects, and remove only test data that was explicitly disposable, once cleanup is approved.
- [ ] **Test the paths a simple run doesn't cover** before releasing changes to them: discovery, the development scheduler, failure and cancellation, and long or multi-lane runs. If one is put off, get an explicit decision on the risk.

## Checklist: release the reviewed source to Production

A release moves **source code and its compatible configuration**, never development data. Don't point the Production alias at a development-backed build. Vercel's real promotion rebuilds with Production settings, and assigning an alias doesn't ([Vercel docs](https://vercel.com/docs/deployments/promoting-a-deployment)). Prefer the push below.

- [ ] **Recheck** branch heads, rules and authorization. Get Russell's yes for anything on the ask-first list, and resolve required checks. Nothing on GitHub blocks a force push or a branch deletion, so do neither.
- [ ] **Merge or rebase onto the current head and test the result.** If that changes the tested code, repeat the affected checks. Record the final commit and the rollback baseline.
- [ ] **List active Production and development jobs,** and agree a release window. Don't rotate credentials or change database or callback routing under running jobs. If dispatch must stop, use a reviewed, reversible pause; don't disable the shared workflows for everyone.
- [ ] **Plan for parts going live at different times.** A merge can build the web app at once, new runs use the updated branch, and scheduled jobs use the default branch. Drain affected work first or make the change compatible.
- [ ] **Check Production's configuration:** `APP_ENVIRONMENT=production`, address, database roles and `GITHUB_WORKFLOW_REF=remote-deployment`. Leave credentials, endpoints, OAuth and data alone unless the release is about them. Run an approved migration only on the right branch and role, with recovery evidence.
- [ ] **Push normally,** or use a pull request. Let `deploy-web` build it, then check that the deployment is READY and has the Production alias. Don't deploy a second time by hand. A manual release must use the same source and Production settings.
- [ ] **Verify Production:** commit, environment and database routing; archive, search and sign-in; marking a set as listened, removing the mark and reloading; error logs. If the worker changed, run one approved, bounded submission, check its commit, target and callbacks, then watch the scheduled path. Looking at pages alone doesn't test media work.
- [ ] **Record** results, limits, commit and deployment IDs and who owns recovery in the vault. Resume paused work only after routing and callbacks are confirmed. Keep Preview's branch and trust rules.

## Checklist: rollback and incident recovery

**A Vercel rollback restores only the web deployment and its settings.** It doesn't undo database changes, workflow code, repository secrets, scheduled runs or jobs already running. Decide on web, worker, configuration and data separately, then check them together.

### Preview

1. **Stop new work** with a reviewed mechanism that affects only Preview, and list pending and active development IDs. If you empty Preview's `GITHUB_DISPATCH_TOKEN`, deploy a new Preview build for it to take effect. That isn't a full pause, because claimed rows may still need reconciling. Keep callbacks working so running jobs can finish. Don't revoke the shared GitHub token or disable shared workflows.
2. **Drain running jobs,** or cancel only the identified development ones. Keep the evidence, reconcile their status through the app, and leave no claimed rows behind.
3. **Pick a verified, development-backed deployment** and a compatible worker branch, or rebuild corrected source with development settings. Check commit, database role, address, callback secret and trust. Don't use builds from before callback isolation, such as the old PR #28 Preview, temporary holding builds, or any that captured the shared owner credential.
4. **Restore only the Preview alias and settings,** rebuilding if settings changed. Keep the current alias until running jobs have finished calling back.
5. **Remove development-only secrets or trust** only with approval and once no job uses them. Never revoke shared providers or reset the development branch as routine rollback. Test recovery before accepting new work.

### Production

1. **Record the incident** and the affected IDs. Pause new work with an approved, narrow mechanism if needed. Protect live content and sign-in data.
2. **Web problem:** roll back in Vercel to the last compatible deployment that really served Production. Check its database settings and migration compatibility first. Never substitute a Preview build.
3. **Worker problem:** revert on `remote-deployment` with a normal commit and push, under the applicable approval. A web rollback doesn't change the branch or the schedule. Pinning dispatch to another ref needs its own approval and a verified Production-capable commit, and it doesn't move the scheduled workflow. Account for both, and for running jobs.
4. **Data problem:** recover only from a reviewed backup or rollback plan. Never reset Production from development, and don't assume old code reverses a migration. Restore secrets only through the approved process.
5. **Verify** alias, commit, database, dispatch ref, scheduler, running jobs, app behavior and callbacks. Reconcile failed jobs through the Production app. Record what is now serving users.

### Stuck Production set runs

| What you see | What to do |
|---|---|
| Stage `queued_recognition` with no workflow behind it | Wait. `finalize` requeues it, or the scheduler does once its heartbeat is 8 hours old ([automatic recovery](docs/recognition.md#automatic-recovery)) |
| Failed at stage `source_unavailable` | Nothing. The source can't be downloaded, and a retry fails the same way. The `process-set` workflow run is green, with a "Source unavailable" notice on its page |
| `recognition_requires_reconciliation` with `in_flight: true`, long expired | Needs guarded manual steps and Russell's yes: vault note `20 Projects/DJ Setlist Generator/DJ Setlist Generator.md`, December 15 |

## Keeping this runbook

Keep this file and the README's deployment pointers the same on `remote-deployment` and `preview`. It describes how things work now. Dated releases, test results and evidence go in the vault note. Don't commit credentials, browser sessions, downloaded media or raw logs. Before pushing a documentation change, check what it deploys: anything under `apps/web/` deploys Production.
