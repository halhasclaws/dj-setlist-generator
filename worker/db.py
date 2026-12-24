"""Lightweight Postgres helpers for worker jobs."""

from __future__ import annotations

from contextlib import contextmanager
import os
import threading
import time
from typing import Any, Iterator

from psycopg import Connection as PgConnection, OperationalError, connect as pg_connect
from psycopg.pq import TransactionStatus
from psycopg.rows import dict_row
from psycopg.types.json import Json

from worker.config import get_settings
from worker.isolation import validate_database_target

ACTIVE_SET_RUN_STATUSES = (
    "dispatched",
    "resolving",
    "recognizing",
    "aggregating",
    "enriching",
    "publishing",
    "cancelling",
)


def _database_url() -> str:
    settings = get_settings()
    if not settings.database_url:
        raise RuntimeError("DATABASE_URL_DIRECT or DATABASE_URL_MIGRATIONS is required for worker jobs")
    validate_database_target(settings.database_url)
    return settings.database_url


@contextmanager
def connect() -> Iterator[Any]:
    """A connection for one helper call: this thread's reused connection, or a
    fresh one when WORKER_DB_REUSE=off (see ReusableConnection)."""
    if not _reuse_enabled():
        with _open_connection() as conn:
            yield conn
        return
    with _thread_connection()() as conn:
        yield conn


# A dropped or hung connection to Neon used to leave a recognition lane silent
# until GitHub killed it. Bound the connect step, keep idle sockets probed, and
# retry only the connect step: a statement is never re-run here.
# Passed to the driver, not added to the URL, so validate_database_target's URL check is unchanged.
CONNECT_KWARGS = {
    "connect_timeout": 10,
    "keepalives": 1,
    "keepalives_idle": 30,
    "keepalives_interval": 10,
    "keepalives_count": 3,
}
CONNECT_ATTEMPTS = 3


def _open_connection() -> Any:
    url = _database_url()
    for attempt in range(1, CONNECT_ATTEMPTS + 1):
        try:
            return pg_connect(url, autocommit=True, row_factory=dict_row, **CONNECT_KWARGS)
        except OperationalError:
            if attempt == CONNECT_ATTEMPTS:
                raise
            time.sleep(2 * attempt)
    raise AssertionError("unreachable")


class ReusableConnection:
    """One connection reused across a worker's many short database steps.

    Opening a connection costs a TLS and login handshake (about 5.8 KB, measured
    Dec 22, 2026), and Neon counts every byte it sends as data transfer (Free
    plan: 5 GB a month). The worker used to open a fresh connection for every
    helper call and recognition step, which was most of its transfer.

    Semantics stay those of a fresh connection per call: a call made while the
    shared connection is already in use (a nested helper inside an open block or
    transaction) gets its own temporary connection, as before, so it commits on
    its own. A connection idle for a while is checked with a tiny query before
    reuse, and a closed, broken or failed one is replaced, so a socket Neon
    dropped quietly costs a reconnect, not a failed step. Statements are never
    re-run here.
    """

    # Reused after this long idle only once a one-row ping succeeds.
    PING_AFTER_IDLE_SECONDS = 30.0

    def __init__(self) -> None:
        import threading

        self._conn: Any = None
        self._url: str | None = None
        self._last_used = 0.0
        self._depth = 0
        self._lock = threading.RLock()

    def _healthy(self) -> bool:
        conn = self._conn
        if conn is None or conn.closed or conn.broken:
            return False
        if conn.info.transaction_status != TransactionStatus.IDLE:
            return False
        if time.monotonic() - self._last_used > self.PING_AFTER_IDLE_SECONDS:
            try:
                conn.execute("select 1")
            except Exception:
                return False
        return True

    @contextmanager
    def __call__(self) -> Iterator[Any]:
        with self._lock:
            url = _database_url()
            if self._depth > 0:
                with _open_connection() as temporary:
                    yield temporary
                return
            if self._url != url or not self._healthy():
                self.close()
                conn = _open_connection()
                if not isinstance(conn, PgConnection):
                    # Not a real psycopg connection (a test double): keep the
                    # old one-connection-per-call behaviour.
                    with conn:
                        yield conn
                    return
                self._conn, self._url = conn, url
            conn = self._conn
            self._depth += 1
            try:
                yield conn
            finally:
                self._depth -= 1
                self._last_used = time.monotonic()
                if conn.broken or conn.closed or conn.info.transaction_status != TransactionStatus.IDLE:
                    self.close()

    def close(self) -> None:
        with self._lock:
            if self._conn is not None:
                try:
                    self._conn.close()
                except Exception:
                    pass
                finally:
                    self._conn = None


_thread_state = threading.local()


def _reuse_enabled() -> bool:
    return os.getenv("WORKER_DB_REUSE", "on").lower() != "off"


def _thread_connection() -> ReusableConnection:
    shared = getattr(_thread_state, "connection", None)
    if shared is None:
        shared = _thread_state.connection = ReusableConnection()
    return shared


def fetch_one(query: str, params: tuple[Any, ...] = ()) -> dict[str, Any] | None:
    with connect() as conn, conn.cursor() as cur:
        cur.execute(query, params)
        return cur.fetchone()


def fetch_all(query: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
    with connect() as conn, conn.cursor() as cur:
        cur.execute(query, params)
        return list(cur.fetchall())


def execute(query: str, params: tuple[Any, ...] = ()) -> None:
    with connect() as conn, conn.cursor() as cur:
        cur.execute(query, params)


def json_value(value: Any) -> Json:
    return Json(value)


def insert_worker_event(
    *,
    event_type: str,
    message: str,
    submission_id: str | None = None,
    set_run_id: str | None = None,
    lease_id: str | None = None,
    details: dict[str, Any] | None = None,
) -> None:
    execute(
        """
        insert into ops.worker_events (
          submission_id,
          set_run_id,
          lease_id,
          event_type,
          message,
          details
        )
        values (%s, %s, %s, %s, %s, %s)
        """,
        (
            submission_id,
            set_run_id,
            lease_id,
            event_type,
            message,
            json_value(details or {}),
        ),
    )


def touch_set_run(set_run_id: str, stage: str | None = None, status: str | None = None) -> None:
    execute(
        """
        update ops.set_runs
        set
          stage = coalesce(%s, stage),
          status = coalesce(%s, status),
          heartbeat_at = now(),
          updated_at = now()
        where id = %s
        """,
        (stage, status, set_run_id),
    )


def mark_run_stage(
    set_run_id: str,
    *,
    status: str,
    stage: str,
    error_summary: str | None = None,
    published_set_id: str | None = None,
) -> dict[str, Any] | None:
    return fetch_one(
        """
        update ops.set_runs
        set status = %s, stage = %s, error_summary = coalesce(%s, error_summary),
            published_set_id = coalesce(%s, published_set_id), heartbeat_at = now(),
            completed_at = case when %s in ('completed', 'failed', 'cancelled') then now() else completed_at end,
            updated_at = now()
        where id = %s and cancel_requested_at is null
          and status not in ('cancelled', 'completed', 'cancelling')
          and stage is distinct from 'publishing_committed'
          and (%s::text is null or source_metadata->>'active_workflow_run_id' is null
               or source_metadata->>'active_workflow_run_id' = %s)
        returning *
        """,
        (status, stage, error_summary, published_set_id, status, set_run_id,
         os.getenv("GITHUB_RUN_ID"), os.getenv("GITHUB_RUN_ID")),
    )


def mark_set_run(
    set_run_id: str,
    *,
    status: str,
    stage: str | None = None,
    error_summary: str | None = None,
    published_set_id: str | None = None,
) -> None:
    execute(
        """
        update ops.set_runs
        set
          status = %s,
          stage = %s,
          error_summary = %s,
          published_set_id = coalesce(%s, published_set_id),
          heartbeat_at = now(),
          completed_at = case when %s in ('completed', 'failed', 'cancelled') then now() else completed_at end,
          updated_at = now()
        where id = %s
          and ((%s = 'completed' and coalesce(%s::uuid, published_set_id) is not null)
               or (cancel_requested_at is null and status not in ('cancelled', 'cancelling', 'completed')
                   and stage is distinct from 'publishing_committed'))
          and (%s::text is null or source_metadata->>'active_workflow_run_id' is null
               or source_metadata->>'active_workflow_run_id' = %s)
        """,
        (status, stage, error_summary, published_set_id, status, set_run_id,
         status, published_set_id, os.getenv("GITHUB_RUN_ID"), os.getenv("GITHUB_RUN_ID")),
    )


def cancel_set_run(set_run_id: str, *, workflow_run_id: str | None) -> dict[str, Any] | None:
    """Acknowledge cancellation once, without overwriting publication or new owners."""
    return fetch_one(
        """
        with cancelled as (
          update ops.set_runs
          set status = 'cancelled', stage = 'cancelled', completed_at = now(),
              heartbeat_at = now(), updated_at = now()
          where id = %s
            and (cancel_requested_at is not null or status = 'cancelling')
            and status <> 'cancelled'
            and published_set_id is null
            and stage is distinct from 'publishing_committed'
            and (%s::text is null or source_metadata->>'active_workflow_run_id' is null
                 or source_metadata->>'active_workflow_run_id' = %s)
          returning id, submission_id
        ), cancelled_leases as (
          update ops.set_run_leases
          set status = 'cancelled', completed_at = now(), updated_at = now()
          where set_run_id in (select id from cancelled)
            and status in ('pending', 'claimed')
        )
        select * from cancelled
        """,
        (set_run_id, workflow_run_id, workflow_run_id),
    )


def update_set_run_metadata(
    set_run_id: str,
    metadata: dict[str, Any],
    *,
    set_title: str | None = None,
    source_url: str | None = None,
    source_platform: str | None = None,
) -> None:
    execute(
        """
        update ops.set_runs
        set
          set_title = coalesce(%s, set_title),
          source_url = coalesce(%s, source_url),
          source_platform = coalesce(%s, source_platform),
          source_metadata = coalesce(source_metadata, '{}'::jsonb) || %s::jsonb,
          heartbeat_at = now(),
          updated_at = now()
        where id = %s
          and cancel_requested_at is null and status not in ('cancelled', 'cancelling')
          and (%s::text is null or source_metadata->>'active_workflow_run_id' is null
               or source_metadata->>'active_workflow_run_id' = %s)
          and coalesce(source_metadata->>'dispatch_generation', '') = %s
        """,
        (
            set_title,
            source_url,
            source_platform,
            json_value(metadata),
            set_run_id,
            *_worker_fence_params(),
        ),
    )


def claim_workflow_run(set_run_id: str, *, workflow_run_id: str, force: bool, dispatch_generation: str | None = None) -> dict[str, Any] | None:
    """Acquire the current attempt without reviving a retired workflow."""
    return fetch_one(
        """
        with current as (
          select id, source_metadata
          from ops.set_runs
          where id = %s and cancel_requested_at is null
            and status not in ('cancelled', 'completed', 'cancelling')
            and published_set_id is null and stage is distinct from 'publishing_committed'
          for update
        )
        update ops.set_runs run
        set source_metadata = coalesce(current.source_metadata, '{}'::jsonb)
              || jsonb_build_object('active_workflow_run_id', %s::text),
            updated_at = now(), heartbeat_at = now()
        from current
        where run.id = current.id
          and not (coalesce(current.source_metadata->'retired_workflow_run_ids', '[]'::jsonb) ? %s)
          and coalesce(current.source_metadata->>'dispatch_generation', '') = %s
          and (current.source_metadata->>'active_workflow_run_id' is null
               or current.source_metadata->>'active_workflow_run_id' = %s
               or (%s and current.source_metadata->>'active_workflow_run_id' = 'awaiting_dispatch'))
        returning current.source_metadata->>'active_workflow_run_id' as previous_workflow_run_id
        """,
        (set_run_id, workflow_run_id, workflow_run_id, dispatch_generation or "", workflow_run_id, force),
    )


def get_run_activity(set_run_id: str) -> dict[str, Any] | None:
    """The few fields a lane's ownership and cancellation check needs, without
    the run's metadata blob (lanes call this often; Neon counts the bytes)."""
    return fetch_one(
        """
        select
          r.status,
          r.cancel_requested_at,
          r.source_metadata->>'active_workflow_run_id' as active_workflow_run_id,
          coalesce(r.source_metadata->>'dispatch_generation', '') as dispatch_generation
        from ops.set_runs r
        inner join ops.submissions s on s.id = r.submission_id
        where r.id = %s
          and r.publication_visibility = 'public'
          and s.visibility = 'public'
        """,
        (set_run_id,),
    )


def get_active_workflow_run_id(set_run_id: str) -> str | None:
    row = fetch_one(
        """
        select source_metadata->>'active_workflow_run_id' as active_workflow_run_id
        from ops.set_runs
        where id = %s
        """,
        (set_run_id,),
    )
    if not row:
        return None

    value = row.get("active_workflow_run_id")
    return str(value) if value else None


# Lock the run before touching its recognition rows. A preflight read alone can
# race cancellation/retry between the check and an INSERT/lease completion.
_WORKER_RUN_FENCE = """
    run.cancel_requested_at is null
    and run.status not in ('cancelled', 'cancelling', 'completed')
    and run.published_set_id is null
    and run.stage is distinct from 'publishing_committed'
    and (%s::text is null or run.source_metadata->>'active_workflow_run_id' is null
         or run.source_metadata->>'active_workflow_run_id' = %s)
    and coalesce(run.source_metadata->>'dispatch_generation', '') = %s
"""


def _worker_fence_params() -> tuple[str | None, str | None, str]:
    owner = os.getenv("GITHUB_RUN_ID")
    return owner, owner, os.getenv("SET_LIST_DISPATCH_GENERATION") or ""


def initialize_set_run_leases(
    set_run_id: str,
    *,
    total_segments: int,
    slot_count: int,
    lease_size: int,
) -> int:
    row = fetch_one(
        f"""
        with owned as (
          select run.id from ops.set_runs run
          where run.id = %s and {_WORKER_RUN_FENCE} for update
        )
        select ops.initialize_set_run_leases(id, %s, %s, %s) as lease_count from owned
        """,
        (set_run_id, *_worker_fence_params(), total_segments, slot_count, lease_size),
    )
    return int(row["lease_count"]) if row else 0


def claim_next_lease(set_run_id: str, *, slot_index: int, worker_name: str) -> dict[str, Any] | None:
    # Global work stealing is retained; the slot is diagnostic, not a filter.
    return fetch_one(
        f"""
        with owned as (
          select run.id from ops.set_runs run
          where run.id = %s and {_WORKER_RUN_FENCE} for update
        ), candidate as (
          select lease.id from ops.set_run_leases lease
          where lease.set_run_id in (select id from owned) and lease.status = 'pending'
          order by lease.segment_start_index asc, lease.id asc
          limit 1 for update skip locked
        )
        update ops.set_run_leases lease
        set status = 'claimed', claimed_by = %s, claimed_at = now(), updated_at = now()
        where lease.id in (select id from candidate)
        returning lease.*
        """,
        (set_run_id, *_worker_fence_params(), worker_name),
    )


def complete_lease(lease_id: str, *, success: bool, error_text: str | None = None) -> None:
    execute(
        f"""
        with owned as (
          select run.id from ops.set_runs run
          where run.id = (select set_run_id from ops.set_run_leases where id = %s)
            and {_WORKER_RUN_FENCE} for update
        )
        update ops.set_run_leases lease
        set status = case when %s then 'completed' else 'failed' end,
            completed_at = case when %s then now() else null end,
            error_text = %s, updated_at = now()
        where lease.id = %s and lease.status = 'claimed'
          and lease.set_run_id in (select id from owned)
        """,
        (lease_id, *_worker_fence_params(), success, success, error_text, lease_id),
    )


def upsert_segment_hit(
    *,
    set_run_id: str,
    lease_id: str | None,
    segment_index: int,
    timestamp_seconds: float,
    track_title: str | None,
    artist: str | None,
    shazam_track_id: str | None,
    recognized: bool,
    raw_data: dict[str, Any] | None,
) -> None:
    execute(
        f"""
        with owned as (
          select run.id from ops.set_runs run
          where run.id = %s and {_WORKER_RUN_FENCE} for update
        )
        insert into ops.segment_hits (
          set_run_id,
          lease_id,
          segment_index,
          timestamp_seconds,
          track_title,
          artist,
          shazam_track_id,
          recognized,
          raw_data
        )
        select id, %s, %s, %s, %s, %s, %s, %s, %s from owned
        on conflict (set_run_id, segment_index)
        do update
        set
          lease_id = excluded.lease_id,
          timestamp_seconds = excluded.timestamp_seconds,
          track_title = excluded.track_title,
          artist = excluded.artist,
          shazam_track_id = excluded.shazam_track_id,
          recognized = excluded.recognized,
          raw_data = excluded.raw_data
        """,
        (
            set_run_id,
            *_worker_fence_params(),
            lease_id,
            segment_index,
            timestamp_seconds,
            track_title,
            artist,
            shazam_track_id,
            recognized,
            json_value(raw_data) if raw_data is not None else None,
        ),
    )


def _trim_shazam_sql(expr: str) -> str:
    """SQL keeping only what aggregation reads from a Shazam reply: the match
    list (offsets, skews) and the track's ISRC. Key presence and types are kept,
    so coverage and validity checks see the same shape."""
    expr = f"({expr})"
    return f"""(case when jsonb_typeof({expr}) = 'object' then
        ({expr} - array(select k from jsonb_object_keys({expr}) k where k not in ('matches', 'track')))
        || case when jsonb_typeof({expr}->'track') = 'object'
             then jsonb_build_object('track', jsonb_strip_nulls(jsonb_build_object('isrc', {expr}->'track'->'isrc')))
             else '{{}}'::jsonb end
      else {expr} end)"""


_SR = "(h.raw_data->'shared_recognition')"
_TRIMMED_RAW_DATA = f"""case
      when jsonb_typeof({_SR}) = 'object' then
        (h.raw_data - 'shared_recognition') || jsonb_build_object('shared_recognition',
          ({_SR} - 'attempts')
          || case when jsonb_typeof({_SR}->'response') = 'object' then
               jsonb_build_object('response', ({_SR}->'response')
                 || case when jsonb_typeof({_SR}->'response'->'raw_data') = 'object'
                      then jsonb_build_object('raw_data', {_trim_shazam_sql(_SR + "->'response'->'raw_data'")})
                      else '{{}}'::jsonb end)
             else '{{}}'::jsonb end)
      else {_trim_shazam_sql('h.raw_data')}
    end"""


def list_segment_hits(set_run_id: str) -> list[dict[str, Any]]:
    # Only what coverage checks and aggregation read: the full ~5 KB Shazam
    # track body and the attempt history stay in the database (Neon data
    # transfer, Dec 2026).
    return fetch_all(
        f"""
        select
          h.id, h.set_run_id, h.lease_id, h.segment_index, h.timestamp_seconds,
          h.recognized, h.track_title, h.artist, h.shazam_track_id,
          {_TRIMMED_RAW_DATA} as raw_data
        from ops.segment_hits h
        where h.set_run_id = %s
        order by h.segment_index asc
        """,
        (set_run_id,),
    )


def claim_inline_publish(set_run_id: str, *, workflow_run_id: str, slot_index: int) -> bool:
    """Let exactly one recognition lane of a workflow run publish its set in place.

    The claim succeeds only once every lease of the run is completed, the run is
    unpublished and still owned by this workflow run, and no lane of this
    workflow run has claimed before. Concurrent claims serialise on the row lock;
    the loser re-reads the claimed row and matches nothing.
    """
    row = fetch_one(
        """
        update ops.set_runs run
        set source_metadata = coalesce(run.source_metadata, '{}'::jsonb) || jsonb_build_object(
              'inline_publish_claim', jsonb_build_object(
                'workflow_run_id', %s::text, 'slot_index', %s::int, 'claimed_at', now())),
            updated_at = now()
        where run.id = %s
          and run.published_set_id is null
          and run.cancel_requested_at is null
          and run.status not in ('cancelled', 'completed', 'cancelling', 'failed')
          and run.stage is distinct from 'publishing_committed'
          and run.source_metadata->>'active_workflow_run_id' = %s::text
          and coalesce(run.source_metadata->'inline_publish_claim'->>'workflow_run_id', '') <> %s::text
          and exists (select 1 from ops.set_run_leases lease where lease.set_run_id = run.id)
          and not exists (
            select 1 from ops.set_run_leases lease
            where lease.set_run_id = run.id and lease.status <> 'completed'
          )
        returning run.id
        """,
        (workflow_run_id, slot_index, set_run_id, workflow_run_id, workflow_run_id),
    )
    return row is not None


def get_lease_rollup(set_run_id: str) -> dict[str, Any] | None:
    return fetch_one(
        """
        select
          count(*) filter (where status = 'pending') as pending_count,
          count(*) filter (where status = 'claimed') as claimed_count,
          count(*) filter (where status = 'completed') as completed_count,
          count(*) filter (where status = 'failed') as failed_count,
          count(*) as total_count
        from ops.set_run_leases
        where set_run_id = %s
        """,
        (set_run_id,),
    )


def mark_submission(
    submission_id: str,
    *,
    status: str,
    error_summary: str | None = None,
) -> None:
    execute(
        """
        update ops.submissions
        set
          status = %s,
          error_summary = %s,
          completed_at = case when %s in ('completed', 'partial', 'failed', 'cancelled') then now() else completed_at end,
          updated_at = now()
        where id = %s
        """,
        (status, error_summary, status, submission_id),
    )


def finalize_submission_from_runs(submission_id: str) -> None:
    rollup = fetch_one(
        """
        select
          count(*) filter (where status = 'queued' or status = any(%s)) as active_count,
          count(*) filter (where status = 'completed') as completed_count,
          count(*) filter (where status = 'failed') as failed_count,
          count(*) filter (where status = 'cancelled') as cancelled_count,
          count(*) as total_count
        from ops.set_runs
        where submission_id = %s
        """,
        (list(ACTIVE_SET_RUN_STATUSES), submission_id),
    )

    if not rollup or int(rollup["total_count"] or 0) == 0:
        return

    if int(rollup["active_count"] or 0) > 0:
        mark_submission(submission_id, status="running")
        return

    completed = int(rollup["completed_count"] or 0)
    failed = int(rollup["failed_count"] or 0)
    cancelled = int(rollup["cancelled_count"] or 0)
    total = int(rollup["total_count"] or 0)

    if failed > 0 and completed > 0:
        mark_submission(submission_id, status="partial")
        return

    if failed > 0:
        mark_submission(submission_id, status="failed")
        return

    if cancelled == total:
        mark_submission(submission_id, status="cancelled")
        return

    mark_submission(submission_id, status="completed")
