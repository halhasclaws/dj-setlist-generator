"""Dry run: put the published archive through the discovery AI review.

Reads public sets per artist from the database (SELECT only), builds a profile
of each artist the way a first discovery does (web search, no accepted sets),
judges every set with the same review discovery uses, and writes a JSON report
of every verdict. It never changes the database: removing anything it flags is
a separate step that needs Russell's yes.

    python scripts/review_archive.py --out review.json [--artists "DJ Pipe,Korsakow"]
        [--submissions <uuid,...>]

--submissions limits the review to the sets published by those artist
submissions (for example the discoveries that ran without the review); the
artist profile is still built from all of that artist's public sets.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import discovery_review  # noqa: E402
from worker.db import fetch_all  # noqa: E402

SITE = "https://dj-setlist-generator.vercel.app/sets/"

SETS_QUERY = """
select s.id::text as set_id, s.slug, s.title, s.uploader, s.duration_seconds, s.source_url,
       s.created_at, a.name as artist_name, a.id::text as artist_id,
       (select r.submission_id::text from ops.set_runs r
          where r.published_set_id = s.id order by r.created_at limit 1) as submission_id
from app.sets s
join app.set_artists sa on sa.set_id = s.id and sa.role = 'primary'
join app.artists a on a.id = sa.artist_id
where s.visibility = 'public'
order by a.name, s.created_at
"""

ALIASES_QUERY = """
select distinct on (lower(artist_name)) lower(artist_name) as key, artist_aliases
from ops.submissions
where mode = 'artist' and visibility = 'public' and artist_name is not null
order by lower(artist_name), created_at desc
"""


def _candidate(row: dict) -> discovery_review.Candidate:
    seconds = row.get("duration_seconds")
    year = None  # the upload year isn't stored
    return discovery_review.Candidate(
        title=row.get("title") or "",
        channel=row.get("uploader") or "",
        minutes=round(float(seconds) / 60) if seconds else None,
        year=year,
        url=row.get("source_url") or "",
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True)
    parser.add_argument("--artists", default="")
    parser.add_argument("--submissions", default="")
    args = parser.parse_args()

    only_artists = {a.strip().lower() for a in args.artists.split(",") if a.strip()}
    only_submissions = {s.strip() for s in args.submissions.split(",") if s.strip()}

    rows = fetch_all(SETS_QUERY)
    aliases = {r["key"]: (r.get("artist_aliases") or []) for r in fetch_all(ALIASES_QUERY)}
    by_artist: dict[str, list[dict]] = defaultdict(list)
    for row in rows:
        by_artist[row["artist_name"]].append(row)

    report = {"started": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "artists": []}
    totals = defaultdict(int)
    for artist, sets in by_artist.items():
        if only_artists and artist.lower() not in only_artists:
            continue
        targets = [r for r in sets if not only_submissions or r.get("submission_id") in only_submissions]
        if not targets:
            continue
        names = [str(a) for a in aliases.get(artist.lower(), []) if str(a).strip()]
        entry = {"artist": artist, "sets": len(sets), "reviewed": len(targets), "verdicts": []}
        try:
            profile = discovery_review.build_profile(artist, names, [_candidate(r) for r in sets], accepted=(), web=True)
            verdicts = discovery_review.review(artist, profile["profile"], [_candidate(r) for r in targets])
            entry["profile"] = profile.get("profile")
        except Exception as exc:  # report and move on to the next artist
            entry["error"] = f"{type(exc).__name__}: {exc}"[:500]
            report["artists"].append(entry)
            print(f"{artist}: review failed: {entry['error']}", flush=True)
            continue
        for row, verdict in zip(targets, verdicts):
            totals[verdict.verdict] += 1
            entry["verdicts"].append({
                "set_id": row["set_id"],
                "title": row.get("title"),
                "uploader": row.get("uploader"),
                "minutes": _candidate(row).minutes,
                "url": SITE + row["slug"],
                "source_url": row.get("source_url"),
                "verdict": verdict.verdict,
                "kind": verdict.kind,
                "reason": verdict.reason,
            })
        for v in entry["verdicts"]:
            if v["verdict"] != "keep":
                # Logged too, so the result can be read from the job log alone.
                print("VERDICT\t" + json.dumps({"artist": artist, **v}), flush=True)
        rejected = sum(v["verdict"] == "reject" for v in entry["verdicts"])
        print(f"{artist}: {rejected} reject of {len(targets)}", flush=True)
        report["artists"].append(entry)
        Path(args.out).write_text(json.dumps(report, indent=1, default=str))

    report["finished"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    report["totals"] = dict(totals)
    Path(args.out).write_text(json.dumps(report, indent=1, default=str))
    print(json.dumps(report["totals"]), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
