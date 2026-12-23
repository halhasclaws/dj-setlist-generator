"""Discover artist jobs and persist queued set runs."""

from __future__ import annotations

import argparse
import os

import discovery_review
from checkpoint_manager import ArtistManager
from config import Config
from source_url_normalizer import resolve_canonical_source_url
from worker.callbacks import post_callback
from worker.config import get_settings
from worker.db import execute, fetch_all, fetch_one, finalize_submission_from_runs, insert_worker_event, json_value, mark_submission
from worker.providers.ytdlp import DjSetDiscoverer
from worker.source_availability import SOURCE_UNAVAILABLE_STAGE


def _dispatch_pending(submission_id: str | None = None) -> None:
    """Start the queued sets now. Best effort: the sets are already queued, and
    the workflow's finalize step dispatches them too, so a failed call must not
    mark a finished discovery as failed (Dec 23, 2026: Project Pablo)."""
    settings = get_settings()
    if not settings.api_base_url or not settings.internal_secret:
        return

    try:
        post_callback(
            settings,
            "/api/internal/dispatch-pending",
            timeout=30,
        ).raise_for_status()
    except Exception as exc:
        print(f"Dispatch after discovery failed; finalize will dispatch: {type(exc).__name__}")
        try:
            insert_worker_event(
                submission_id=submission_id,
                event_type="submission.dispatch_deferred",
                message=f"Dispatch after discovery failed ({type(exc).__name__}); the finalize step dispatches instead",
            )
        except Exception:
            pass


def _prior_runs(
    artist_name: str, submission_id: str
) -> tuple[set[str], list[discovery_review.Candidate], set[str]]:
    """Sources cancelled for this artist before, sets already accepted for them,
    and every URL those accepted sets are known by.

    A source that was cancelled in an earlier discovery and never completed is
    skipped, so re-running discovery for an artist (to pick up new sets) does
    not queue the wrong matches again. A source an earlier public discovery for
    this artist already completed is left out before the AI review, so the
    weekly refresh only reviews and queues sets that are new. A source whose
    run failed in the last 30 days because the source itself was unavailable
    (offline livestream, age-restricted, copyright-blocked, private, removed)
    is skipped too, so each weekly refresh doesn't queue it to fail again; after
    30 days it is tried once more in case it came back.
    """
    rows = fetch_all(
        """
        select r.source_url, r.status, r.set_title, r.source_metadata, s.visibility
        from ops.set_runs r
        join ops.submissions s on s.id = r.submission_id
        where lower(s.artist_name) = lower(%s)
          and r.submission_id <> %s
          and (r.status in ('cancelled', 'completed')
            or (r.status = 'failed' and r.stage = %s
              and r.updated_at > now() - interval '30 days'))
        order by r.created_at desc
        limit 2000
        """,
        (artist_name, submission_id, SOURCE_UNAVAILABLE_STAGE),
    )
    cancelled: set[str] = set()
    completed: set[str] = set()
    accepted: list[discovery_review.Candidate] = []
    known: set[str] = set()
    for row in rows:
        url = row.get("source_url") or ""
        if row.get("status") == "completed":
            completed.add(url)
            meta = row.get("source_metadata") or {}
            if not isinstance(meta, dict):
                meta = {}
            if row.get("visibility", "public") == "public":
                known.add(url)
                for link in meta.get("source_links") or []:
                    if isinstance(link, dict) and link.get("url"):
                        known.add(str(link["url"]))
            accepted.append(
                discovery_review.Candidate(
                    title=row.get("set_title") or "",
                    channel=str(meta.get("event") or ""),
                    minutes=meta.get("duration_minutes"),
                    year=meta.get("year"),
                    url=url,
                )
            )
        else:
            cancelled.add(url)
    known.discard("")
    return cancelled - completed, accepted, known


def _ai_review_blocker(requester_is_admin: bool) -> str | None:
    """Why the AI review can't run for this submission, or None when it can.

    The review runs on Russell's Claude subscription, so only submissions an
    app admin made get it. When the plan is out of usage, discovery runs the
    way it did before the review existed instead of failing.
    """
    if Config.DISCOVERY_AI_REVIEW == "off":
        return "turned off"
    if not requester_is_admin:
        return "requester is not an admin"
    if not discovery_review.available():
        return "claude CLI not installed"
    if not discovery_review.can_run():
        return "Claude usage unavailable"
    return None


# A discovery the AI review should have checked but couldn't is held, not
# queued unchecked: on Dec 18-20, 2026 Claude was signed out and 11 refreshes
# published 107 unreviewed sets, some by other artists. The weekly refresh
# retries a held artist about 3 hours later (apps/web/lib/jobs/weekly-refresh.ts
# matches this prefix). DISCOVERY_REVIEW_REQUIRED=false restores the old
# behaviour of queuing without the review.
HELD_SUMMARY_PREFIX = "Held: AI review unavailable"
_HOLD_BLOCKERS = {"claude CLI not installed", "Claude usage unavailable"}


def _review_required(requester_is_admin: bool) -> bool:
    return (
        requester_is_admin
        and Config.DISCOVERY_AI_REVIEW != "off"
        and os.getenv("DISCOVERY_REVIEW_REQUIRED", "true").strip().lower() != "false"
    )


def _hold_for_review(submission_id: str, artist_name: str, reason: str) -> None:
    insert_worker_event(
        submission_id=submission_id,
        event_type="submission.discovery.review_held",
        message=f"Discovery for {artist_name} held, nothing queued: AI review unavailable ({reason}); retried in about 3 hours",
    )
    mark_submission(
        submission_id,
        status="failed",
        error_summary=f"{HELD_SUMMARY_PREFIX} ({reason}); retried in about 3 hours",
    )


def _ai_review(
    submission_id: str,
    artist_name: str,
    aliases: list[str],
    candidates: list[discovery_review.Candidate],
    accepted: list[discovery_review.Candidate],
) -> list[discovery_review.Verdict] | None:
    """Ask Claude which candidates are this artist's sets. None means no review ran."""
    if not candidates:
        return None
    try:
        profile = discovery_review.build_profile(
            artist_name, aliases, candidates, accepted=accepted, web=not accepted
        )
        verdicts = discovery_review.review(artist_name, profile["profile"], candidates)
    except Exception as exc:  # the review is an extra filter; discovery still works without it
        insert_worker_event(
            submission_id=submission_id,
            event_type="submission.discovery.review_failed",
            message=f"AI review failed: {exc}"[:500],
        )
        return None
    insert_worker_event(
        submission_id=submission_id,
        event_type="submission.discovery.reviewed",
        message=(
            f"AI review rejected {sum(v.verdict == 'reject' for v in verdicts)} of {len(verdicts)} candidates"
            f" ({sum(v.reason.startswith(discovery_review.ESCALATE_MODEL + ':') for v in verdicts)} after a second look)"
        ),
        details={"profile": profile.get("profile"), "namesakes": profile.get("namesakes")},
    )
    return verdicts


def run(submission_id: str, requester_is_admin: bool = False) -> None:
    # The worker role cannot read authn; the app passes requester_is_admin in.
    submission = fetch_one(
        """
        select s.id, s.artist_name, s.artist_aliases, s.max_sets_override
        from ops.submissions s
        where s.id = %s
        """,
        (submission_id,),
    )
    if not submission:
        raise RuntimeError(f"Submission {submission_id} was not found")

    artist_name = submission.get("artist_name")
    if not artist_name:
        raise RuntimeError(f"Submission {submission_id} is missing artist_name")
    artist_aliases = submission.get("artist_aliases") or []
    if not isinstance(artist_aliases, list):
        artist_aliases = []
    search_names = [artist_name, *[str(alias).strip() for alias in artist_aliases if str(alias).strip()]]

    insert_worker_event(
        submission_id=submission_id,
        event_type="submission.discovery.started",
        message=f"Starting discovery for {artist_name}",
    )
    mark_submission(submission_id, status="running")

    review_blocker = _ai_review_blocker(requester_is_admin)
    if review_blocker in _HOLD_BLOCKERS and _review_required(requester_is_admin):
        _hold_for_review(submission_id, artist_name, review_blocker)
        return
    if review_blocker and Config.DISCOVERY_AI_REVIEW != "off":
        insert_worker_event(
            submission_id=submission_id,
            event_type="submission.discovery.review_skipped",
            message=f"AI review skipped: {review_blocker}",
        )
    # The deep SoundCloud searches pull in many wrong sets, so in auto mode they
    # only run when the review will be there to filter them.
    deep_soundcloud = Config.DISCOVERY_DEEP_SOUNDCLOUD == "true" or (
        Config.DISCOVERY_DEEP_SOUNDCLOUD == "auto" and review_blocker is None
    )

    original_max_sets = Config.MAX_SETS_PER_ARTIST
    try:
        if submission.get("max_sets_override"):
            Config.MAX_SETS_PER_ARTIST = int(submission["max_sets_override"])

        artist_manager = ArtistManager(artist_name)
        sets = DjSetDiscoverer(
            artist_manager=artist_manager, search_names=search_names, deep_soundcloud=deep_soundcloud
        ).discover()
        canonical_sets = []
        for candidate in sets:
            canonical_url = resolve_canonical_source_url(candidate.url)
            raw_source_links = candidate.source_links or [
                {
                    "url": candidate.url,
                    "platform": candidate.platform,
                    "title": candidate.title,
                    "duration_seconds": candidate.duration_minutes * 60 if candidate.duration_minutes else None,
                    "is_primary": True,
                    "metadata": {
                        "event": candidate.event,
                        "year": candidate.year,
                        "duration_minutes": candidate.duration_minutes,
                    },
                }
            ]
            canonical_source_links = []
            for source_link in raw_source_links:
                link_url = str(source_link.get("url") or candidate.url)
                canonical_source_links.append(
                    {
                        **dict(source_link),
                        "url": resolve_canonical_source_url(link_url),
                    }
                )
            canonical_sets.append((candidate, canonical_url, canonical_source_links))

        skip_urls, accepted, known_urls = _prior_runs(artist_name, submission_id)
        skipped = [entry for entry in canonical_sets if entry[1] in skip_urls]
        canonical_sets = [entry for entry in canonical_sets if entry[1] not in skip_urls]
        # Sets an earlier discovery for this artist already processed need no
        # second review or run; they are counted, not stored, to keep tables small.
        already_known = [
            entry
            for entry in canonical_sets
            if entry[1] in known_urls or any(str(link.get("url") or "") in known_urls for link in entry[2])
        ]
        canonical_sets = [entry for entry in canonical_sets if entry not in already_known]

        verdicts = None if review_blocker else _ai_review(
            submission_id,
            artist_name,
            search_names[1:],
            [
                discovery_review.Candidate(
                    title=candidate.title,
                    channel=candidate.event or "",
                    minutes=candidate.duration_minutes,
                    year=candidate.year,
                    url=canonical_url,
                    description=getattr(candidate, "description", "") or "",
                )
                for candidate, canonical_url, _ in canonical_sets
            ],
            accepted,
        )
        if verdicts is None and canonical_sets and review_blocker is None and _review_required(requester_is_admin):
            # The review should have run but failed part way (logged as review_failed).
            _hold_for_review(submission_id, artist_name, "review failed")
            return
        rejected = []
        if verdicts is not None:
            rejected = [(entry, v) for entry, v in zip(canonical_sets, verdicts) if v.verdict == "reject"]
            canonical_sets = [entry for entry, v in zip(canonical_sets, verdicts) if v.verdict != "reject"]
        sets = [candidate for candidate, _, _ in canonical_sets]

        # A re-run rewrites this run's candidates but keeps earlier rejected or
        # skipped rows the new search didn't find again, so the record of what
        # was dropped (and why) survives.
        run_urls = sorted(
            {canonical_url for _, canonical_url, _ in [*canonical_sets, *skipped, *(entry for entry, _ in rejected)]}
            | {
                str(link.get("url") or canonical_url)
                for _, canonical_url, links in canonical_sets
                for link in links
            }
        )
        execute(
            """
            delete from ops.discovery_candidates
            where submission_id = %s
              and (status not in ('rejected', 'skipped') or source_url = any(%s::text[]))
            """,
            (submission_id, run_urls),
        )

        dropped = [(entry, "skipped", "cancelled in an earlier discovery") for entry in skipped]
        dropped += [(entry, "rejected", f"AI review: {v.kind}: {v.reason}") for entry, v in rejected]
        for (candidate, canonical_url, _), status, reason in dropped:
            execute(
                """
                insert into ops.discovery_candidates (
                  submission_id, source_url, source_platform, source_title,
                  duration_seconds, status, rejection_reason, metadata
                )
                values (%s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    submission_id,
                    canonical_url,
                    candidate.platform,
                    candidate.title,
                    candidate.duration_minutes * 60 if candidate.duration_minutes else None,
                    status,
                    reason[:500],
                    json_value({"primary_source_url": canonical_url, "is_primary": True}),
                ),
            )

        for candidate, canonical_url, source_links in canonical_sets:
            for source_link in source_links:
                is_primary = source_link.get("url") == canonical_url
                execute(
                    """
                    insert into ops.discovery_candidates (
                      submission_id,
                      source_url,
                      source_platform,
                      source_title,
                      duration_seconds,
                      status,
                      metadata
                    )
                    values (%s, %s, %s, %s, %s, %s, %s)
                    """,
                    (
                        submission_id,
                        source_link.get("url") or canonical_url,
                        source_link.get("platform") or candidate.platform,
                        source_link.get("title") or candidate.title,
                        source_link.get("duration_seconds")
                        or (candidate.duration_minutes * 60 if candidate.duration_minutes else None),
                        "accepted" if is_primary else "alternate",
                        json_value(
                            {
                                **dict(source_link.get("metadata") or {}),
                                "primary_source_url": canonical_url,
                                "is_primary": is_primary,
                            }
                        ),
                    ),
                )

        if not sets and accepted:
            # A re-run (such as the weekly refresh) for an artist the archive
            # already covers: finding nothing new is a normal outcome.
            message = (
                f"No new sets ({len(already_known)} already in the archive, "
                f"{len(skipped)} cancelled before, {len(rejected)} rejected by AI review)"
            )
            mark_submission(submission_id, status="completed")
            insert_worker_event(
                submission_id=submission_id,
                event_type="submission.discovery.no_new_sets",
                message=message,
                details={"already_known": len(already_known), "skipped": len(skipped), "rejected": len(rejected)},
            )
            return

        if not sets:
            message = "No DJ sets discovered"
            if dropped:
                message = f"No new DJ sets ({len(skipped)} cancelled before, {len(rejected)} rejected by AI review)"
            mark_submission(submission_id, status="failed", error_summary=message)
            insert_worker_event(
                submission_id=submission_id,
                event_type="submission.discovery.empty",
                message=message,
            )
            return

        for candidate, canonical_url, source_links in canonical_sets:
            execute(
                """
                insert into ops.set_runs (
                  submission_id,
                  requested_by,
                  publication_visibility,
                  status,
                  stage,
                  source_url,
                  source_platform,
                  set_title,
                  create_playlist,
                  source_metadata,
                  published_set_id,
                  completed_at
                )
                select
                  s.id,
                  s.requested_by,
                  'public',
                  case when pub.published_set_id is not null then 'completed' else 'queued' end,
                  case when pub.published_set_id is not null then 'deduped' else null end,
                  %s,
                  %s,
                  %s,
                  s.create_playlist,
                  %s,
                  pub.published_set_id,
                  case when pub.published_set_id is not null then now() else null end
                from ops.submissions s
                left join lateral (
                  select pub.published_set_id
                  from ops.set_runs pub
                  join app.sets published on published.id = pub.published_set_id
                  where pub.source_url = %s
                    and pub.status = 'completed'
                    and pub.publication_visibility = 'public'
                    and published.visibility = 'public'
                    and pub.archive_removed_at is null
                    and pub.published_set_id is not null
                  limit 1
                ) pub on true
                where s.id = %s
                  and s.visibility = 'public'
                  and not exists (
                    select 1
                    from ops.set_runs existing
                    where existing.submission_id = s.id
                      and existing.source_url = %s
                  )
                """,
                (
                    canonical_url,
                    candidate.platform,
                    candidate.title,
                    json_value(
                        {
                            "event": candidate.event,
                            "year": candidate.year,
                            "duration_minutes": candidate.duration_minutes,
                            "source_links": source_links,
                        }
                    ),
                    canonical_url,
                    submission_id,
                    canonical_url,
                ),
            )

        insert_worker_event(
            submission_id=submission_id,
            event_type="submission.discovery.completed",
            message=f"Queued {len(sets)} discovered sets" + (f" ({len(already_known)} already in the archive)" if already_known else ""),
            details={"set_count": len(sets), "already_known": len(already_known)},
        )

        # If all discovered sets were deduped (already published), finalise the submission
        # immediately — no worker will complete runs to trigger this otherwise.
        queued_count = fetch_one(
            """
            select count(*) as count
            from ops.set_runs
            where submission_id = %s and status = 'queued'
            """,
            (submission_id,),
        )
        if not queued_count or int(queued_count.get("count") or 0) == 0:
            finalize_submission_from_runs(submission_id)
        else:
            mark_submission(submission_id, status="running")
            _dispatch_pending(submission_id)
    except Exception as exc:
        mark_submission(submission_id, status="failed", error_summary=str(exc))
        insert_worker_event(
            submission_id=submission_id,
            event_type="submission.discovery.failed",
            message=str(exc),
        )
        raise
    finally:
        Config.MAX_SETS_PER_ARTIST = original_max_sets


def main() -> None:
    parser = argparse.ArgumentParser(description="Discover artist sets for a queued submission")
    parser.add_argument("--submission-id", required=True)
    parser.add_argument("--requester-is-admin", choices=["true", "false"], default="false")
    args = parser.parse_args()
    run(args.submission_id, requester_is_admin=args.requester_is_admin == "true")


if __name__ == "__main__":
    main()
