"""Tell a source that is gone for good from a download that just failed.

A set whose source YouTube will never serve again (an ended livestream with no
recording, an age-restricted upload, a video blocked by a copyright claim, a
private or removed video, a deleted SoundCloud track) used to burn three full
workflow retries and then fail as "Non-throttle workflow recovery exhausted",
which reads like a stuck pipeline. Bootstrap now fails such a run once, at once,
with a plain reason, and discovery skips the source for a while instead of
queuing it again. The set run is marked failed; the workflow run is not, because
the worker did its job (SourceUnavailableError, handled in process_set.main).

Only messages that are specific about the cause match. A bot check ("Sign in
to confirm you're not a bot"), a 403, a timeout or a bare "Video unavailable"
stay ordinary failures, because a retry can get past those.
"""

from __future__ import annotations

import re

# (reason code, plain summary, pattern matched against the error text)
_RULES: tuple[tuple[str, str, re.Pattern[str]], ...] = (
    (
        "livestream_offline",
        "the source is a livestream that is offline and has no recording",
        re.compile(r":\s*Offline\.?\s*$|this live event (?:will begin|has ended)|premieres in", re.I | re.M),
    ),
    (
        "age_restricted",
        "the source is age-restricted, and the worker's YouTube session can't open it",
        re.compile(r"age-restricted|confirm your age|inappropriate for some users", re.I),
    ),
    (
        "copyright_blocked",
        "the source is blocked by a copyright claim",
        re.compile(r"blocked (?:it )?(?:due to the claimed content|on copyright grounds)|copyright claim", re.I),
    ),
    (
        "private",
        "the source is private",
        re.compile(r"private video|this video is private", re.I),
    ),
    (
        "removed",
        "the source was removed",
        re.compile(
            r"video has been removed|account associated with this video has been terminated"
            r"|this video is no longer available"
            # SoundCloud answers 404 for a deleted or private track. Only its own
            # metadata lookup counts, not a 404 on a media segment.
            r"|\[soundcloud[^\]]*\][^\n]*unable to download json metadata: http error 404",
            re.I,
        ),
    ),
    (
        "geo_blocked",
        "the source is blocked in the worker's country",
        re.compile(
            r"not made this video available in your country|blocked it in your country"
            r"|not available from your location due to geo restriction",
            re.I,
        ),
    ),
)

# A bot check or sign-in wall is never a permanent verdict on the source.
_RETRYABLE = re.compile(r"not a bot|sign in to confirm you(?:'|’)re not", re.I)


def classify_unavailable_source(error: BaseException | str) -> tuple[str, str] | None:
    """Return (reason, plain summary) when the error says the source is gone."""
    text = str(error or "")
    if not text or _RETRYABLE.search(text):
        return None
    for reason, summary, pattern in _RULES:
        if pattern.search(text):
            return reason, summary
    return None


SOURCE_UNAVAILABLE_STAGE = "source_unavailable"


class SourceUnavailableError(RuntimeError):
    """The source is gone for good and the set run is already marked so."""

    def __init__(self, reason: str, summary: str) -> None:
        super().__init__(f"Source unavailable: {summary}")
        self.reason = reason
        self.summary = summary
