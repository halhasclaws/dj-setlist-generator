"""Durable ordinary-run recognition using the existing run, lease and hit queue.

A committed reservation counts even if the process dies. Unknown outcomes are
never retried automatically. Production-sized leases and concurrent per-window
reservations preserve the production request pace. The common TrackRecognizer owns retry timing.
"""
from __future__ import annotations

import asyncio
from contextlib import contextmanager
from worker.recognition_transactions import (
    recognition_transaction, retry_lock_timeouts, RolledBackLockTimeout,
)
from dataclasses import asdict
import hashlib
import json
import os
import sys
import time
import uuid

from config import Config
from recognition_transport import RequestDeferred
from recognition_retry_policy import (POLICY_VERSION, RetryDirective, actual_throttle,
    non_throttle_attempts, throttle_streak, throttle_delay, effective_requests)

VERSION = 1
# One recognition session. A lane waits out Shazam cooldowns in place for the
# whole session, so it runs close to GitHub's 6 h job limit (the recognize job's
# timeout is 355 min); only then does the run hand off to a fresh job.
WORKFLOW_SECONDS = int(os.getenv('RECOGNITION_SESSION_SECONDS', str(5 * 3600 + 40 * 60)))
CONTINUATIONS = 256
WINDOW_ATTEMPTS = 8
MAX_REQUESTS = 8192
MAX_AGE = 7 * 86400
REQUEST_SECONDS = 65


class RecognitionPause(RequestDeferred):
    """Safe constant reason, never a provider/SQL message."""


class CooldownPending(RecognitionPause):
    """A shared cooldown is active; carries the remaining wait so a slot can back
    off inside the running job instead of ending the workflow."""

    def __init__(self, retry_in_seconds):
        super().__init__('cooldown_pending')
        self.retry_in_seconds = max(0.0, float(retry_in_seconds))


class RecognitionFence(RuntimeError):
    pass


def valid_result(result):
    return result.is_valid and result.http_status == 200


def valid_coverage(hits, total, *, versioned, step=None):
    if total <= 0 or len(hits) != total:
        return False
    if {int(h.get('segment_index', -1)) for h in hits} != set(range(total)):
        return False
    for hit in hits:
        data = hit.get('raw_data')
        if not isinstance(data, dict):
            return False
        if versioned:
            evidence = data.get('shared_recognition') or {}
            if (evidence.get('version') != VERSION or evidence.get('valid') is not True
                    or evidence.get('in_flight') is not False):
                return False
            from worker.pipeline.models import Recognition
            try:
                response = Recognition.from_checkpoint(evidence['response'])
            except (KeyError, TypeError, ValueError, AttributeError):
                return False
            if (not valid_result(response) or response.segment_index != hit['segment_index']
                    or response.timestamp != hit.get('timestamp_seconds')
                    or (step is not None and response.timestamp != response.segment_index*step)):
                return False
        elif (not isinstance(data.get('matches'),list)
              or ('track' in data and not isinstance(data['track'],dict))
              or (data['matches'] and 'track' not in data)):
            return False
    return True


def audio_fingerprint(path):
    with path.open('rb') as source:
        return hashlib.file_digest(source, 'sha256').hexdigest()


def budget_reason(state, now, *, request=True):
    durable = state.get('policy_version') == POLICY_VERSION
    if not durable and now + REQUEST_SECONDS >= state['created_at'] + MAX_AGE:
        return 'lifetime_time_budget'
    if not durable and state['continuations'] > CONTINUATIONS:
        return 'continuation_budget'
    if request and (effective_requests(state) if durable else state['requests']) >= state['request_limit']:
        return 'recognition_requests_in_flight' if durable and state.get('in_flight') else 'lifetime_request_budget'
    if now + 65 >= state['session_started'] + WORKFLOW_SECONDS:
        return 'workflow_time_budget'
    return None


def admit_sql():
    """The atomic admission check, mirroring budget_reason(). Built per call so
    it reads WORKFLOW_SECONDS when used: a session length set after import (Hal's
    D06 runner sets it from its hooks) must reach the SQL as well as the Python
    check, or the two disagree and refused() reports a fence instead of a pause:
    RecognitionFence(shared_owner_or_scope_changed), and every lane dies at once
    as recognition_request_not_authorized."""
    return ("coalesce(({s}->>'review_required')::boolean,false)=false"
            " AND ({s}->>'requests')::int-coalesce(({s}->>'throttle_requests')::int,0)<({s}->>'request_limit')::int"
            f" AND {{now}}+{REQUEST_SECONDS}<({{s}}->>'session_started')::float8+{WORKFLOW_SECONDS}"
            " AND {now}>=coalesce(({s}->>'provider_next_allowed_at')::float8,0)")


class RecognitionStore:
    def __init__(self, run_id, *, connect=None, workflow_id=None, attempt=None, generation=None):
        from worker.db import connect as default_connect
        self.run_id = str(uuid.UUID(run_id))
        self.connect = connect or default_connect
        self.workflow = workflow_id or os.getenv('GITHUB_RUN_ID')
        self.attempt = attempt or os.getenv('GITHUB_RUN_ATTEMPT', '1')
        self.generation = generation if generation is not None else os.getenv('SET_LIST_DISPATCH_GENERATION', '')
        if not self.workflow or not self.workflow.isdecimal() or not self.attempt.isdecimal():
            raise RecognitionFence('shared_workflow_identity_required')
        self.identity = f'{self.workflow}:{self.attempt}'

    # The run is still ours to recognize. Shared by the locking read, the
    # unlocked read and the atomic counter UPDATE, so all three fence alike.
    FENCE = """r.id=%s AND r.publication_visibility='public'
                    AND r.cancel_requested_at IS NULL
                    AND r.status NOT IN ('cancelled','cancelling','completed')
                    AND r.published_set_id IS NULL AND r.stage IS DISTINCT FROM 'publishing_committed'
                    AND r.source_metadata->>'active_workflow_run_id'=%s
                    AND coalesce(r.source_metadata->>'dispatch_generation','')=%s"""
    SUBMISSION = "u.id=r.submission_id AND u.visibility='public' AND u.cancel_requested_at IS NULL"

    @contextmanager
    def locked(self, *, lock=True):
        """lock=True: serialize on this run's row (begin, prepared, pause only).

        lock=False: a fenced read of committed state, no run/submission lock.
        Per-window steps use it; reserve() and finish() then change the run's
        counters with one atomic UPDATE (counter_update), so the run row is
        locked only for that statement and the commit.

        Why: with about 14 slots on one run, holding the run row for whole
        transactions hit lock_timeout/statement_timeout (shared_storage_error);
        scripts/test-recognition-contention-postgres.py reproduces it. The same
        code runs on Neon and on the D06 local store, and needs no migration.
        """
        from psycopg import Error
        try:
            with recognition_transaction(self.connect) as conn, conn.cursor() as cur:
                cur.execute("SET LOCAL lock_timeout='5s'")
                cur.execute("SET LOCAL statement_timeout='15s'")
                # Only the recognition state is read: the whole run row was ~3 KB per
                # step, sent on every window (Neon data transfer).
                cur.execute(f'''SELECT jsonb_build_object('shared_recognition',r.source_metadata->'shared_recognition') AS source_metadata,
                  extract(epoch FROM clock_timestamp())::float8 AS db_now
                  FROM ops.set_runs r JOIN ops.submissions u ON u.id=r.submission_id
                  WHERE {self.FENCE} AND u.visibility='public' AND u.cancel_requested_at IS NULL
                  {'FOR UPDATE OF r,u' if lock else ''}''', (self.run_id, self.workflow, self.generation))
                row = cur.fetchone()
                if not row:
                    raise RecognitionFence('shared_owner_or_scope_changed')
                state = dict(row['source_metadata'].get('shared_recognition') or {})
                yield cur, row, state
        except RolledBackLockTimeout:
            raise RolledBackLockTimeout(RecognitionFence('shared_storage_error')) from None
        except Error as exc:
            # Class and SQLSTATE only: driver messages can carry SQL values.
            print(f"shared_storage_error: {type(exc).__name__} sqlstate={getattr(exc, 'sqlstate', None)}", file=sys.stderr)
            raise RecognitionFence('shared_storage_error') from None

    # Placeholders for counter_update expressions.
    S = "r.source_metadata->'shared_recognition'"
    NOW = 'c.now'

    def counter_sql(self, changes, *, admit=None, params=()):
        """SQL and parameters for one atomic UPDATE of the run's counters.

        `changes` is a list of (state key, SQL expression). Expressions and
        `admit` (extra SQL conditions) use {s} for the row's shared_recognition
        and {now} for the database clock. PostgreSQL re-reads the row after any
        lock wait and re-evaluates both against the newest committed version, so
        concurrent slots never lose an increment and no read-modify-write holds
        the row. `params` fill %s placeholders in `changes` (`admit` takes
        none). The statement returns (state, db_now), or no row when the fence,
        owner or `admit` no longer holds.
        """
        fmt = dict(s=self.S, now=self.NOW)
        pairs = ','.join(f"'{key}',{expr.format(**fmt)}" for key, expr in changes)
        return (f'''UPDATE ops.set_runs r SET source_metadata=jsonb_set(r.source_metadata,'{{shared_recognition}}',
              {self.S}||jsonb_build_object({pairs})),heartbeat_at=now(),updated_at=now()
            FROM (SELECT extract(epoch FROM clock_timestamp())::float8 AS now) c
            WHERE {self.FENCE}
              AND EXISTS (SELECT 1 FROM ops.submissions u WHERE {self.SUBMISSION})
              AND {self.S}->>'owner'=%s AND {self.S}->'policy_version'=to_jsonb(%s::int)
              {('AND ' + admit.format(**fmt)) if admit else ''}
            RETURNING {self.S} AS state, c.now AS db_now''',
            (*params, self.run_id, self.workflow, self.generation, self.identity, POLICY_VERSION))

    def counter_update(self, cur, changes, *, admit=None, params=()):
        """Run counter_sql; returns (new state, now) or None when refused."""
        cur.execute(*self.counter_sql(changes, admit=admit, params=params))
        row = cur.fetchone()
        return (row['state'], row['db_now']) if row else None

    def save(self, cur, state):
        cur.execute('''UPDATE ops.set_runs SET source_metadata=jsonb_set(source_metadata,
          '{shared_recognition}',%s::jsonb),heartbeat_at=now(),updated_at=now() WHERE id=%s''',
                    (json.dumps(state), self.run_id))

    def require_state(self, state):
        if (state.get('version') != VERSION or state.get('policy_version') != POLICY_VERSION
                or state.get('owner') != self.identity):
            raise RecognitionFence('shared_continuation_owner_changed')

    @retry_lock_timeouts
    def begin(self):
        """Count continuation before download; return None for legacy evidence."""
        reason = None
        with self.locked() as (cur, row, state):
            cur.execute("SELECT obj_description('ops.claim_next_dispatchable_set_run(integer)'::regprocedure,'pg_proc') AS marker")
            if cur.fetchone()['marker'] != 'shared-recognition-throttle-v3':
                raise RecognitionFence('shared_recognition_migration_required')
            if not state:
                cur.execute('''SELECT (SELECT count(*) FROM ops.segment_hits WHERE set_run_id=%s)
                  +(SELECT count(*) FROM ops.set_run_leases WHERE set_run_id=%s) AS n''',
                            (self.run_id, self.run_id))
                if cur.fetchone()['n']:
                    return None
                state = dict(version=VERSION, policy_version=POLICY_VERSION, created_at=row['db_now'], continuations=0,
                    requests=0, throttle_requests=0, session_requests=0, deadline=row['db_now']+MAX_AGE, next_allowed_at=0,
                    provider_next_allowed_at=0, consecutive_limits=0, in_flight=False, in_flight_until=0,
                    paused=False, review_required=False, used_owners=[], request_limit=MAX_REQUESTS)
            if state.get('version') != VERSION:
                raise RecognitionFence('shared_policy_version_unknown')
            if self.identity in state.get('used_owners', []):
                raise RecognitionFence('shared_continuation_replayed')
            cur.execute("SELECT count(*) AS n FROM ops.segment_hits WHERE set_run_id=%s AND raw_data->'shared_recognition'->>'in_flight'='true'", (self.run_id,))
            if state.get('in_flight') or state.get('review_required') or cur.fetchone()['n']:
                raise RecognitionPause('recognition_requires_reconciliation')
            if state.get('policy_version', 1) not in (1, 2, POLICY_VERSION):
                raise RecognitionFence('shared_policy_version_unknown')
            # Clean legacy evidence remains immutable. Only the scheduling policy
            # upgrades, never an unknown request or a completed response.
            if state.get('policy_version') != POLICY_VERSION:
                cur.execute('SELECT raw_data FROM ops.segment_hits WHERE set_run_id=%s', (self.run_id,))
                attempts = [a for h in cur.fetchall()
                            for a in (h['raw_data'].get('shared_recognition') or {}).get('attempts', [])]
                state['throttle_requests'] = sum(actual_throttle(a) for a in attempts)
                effective_requests(state)  # Refuse inconsistent accounting.
            state['policy_version'] = POLICY_VERSION
            state.pop('spacing_seconds', None)
            state.pop('active_index', None)
            state.pop('token', None)
            now = row['db_now']
            if self.complete(cur,state):
                state.update(owner=self.identity, paused=False, reason=None)
                self.save(cur,state)
                return state
            if effective_requests(state) >= state['request_limit']:
                reason = 'lifetime_request_budget'
            elif now < state['next_allowed_at']:
                reason = 'cooldown_pending'
            if reason:
                state.update(paused=True, reason=reason)
                self.save(cur, state)
            else:
                # The checks above proved no window is in flight, so the
                # counter reserve()/finish() maintain starts from zero.
                state.update(owner=self.identity, continuations=state['continuations']+1,
                    session_started=now, session_requests=0, paused=False, reason=None,
                    in_flight_count=0,
                    used_owners=state.get('used_owners', []) + [self.identity])
                self.save(cur, state)
        if reason:
            raise RecognitionPause(reason)
        return state

    @retry_lock_timeouts
    def prepared(self, context, *, slot_count=1, lease_size=1):
        fingerprint = audio_fingerprint(context.audio_file)
        geometry = dict(segment_duration=Config.SEGMENT_DURATION,
                        segment_overlap=Config.SEGMENT_OVERLAP, segment_count=context.total_segments)
        reason = None
        with self.locked() as (cur, row, state):
            self.require_state(state)
            expected = state.get('audio_sha256')
            if expected and (expected != fingerprint or state.get('geometry') != geometry
                             or state.get('source_url') != context.source_url):
                reason = 'prepared_audio_changed'
                state.update(paused=True, review_required=True, reason=reason)
            elif context.total_segments <= 0 or context.total_segments > MAX_REQUESTS:
                reason = 'source_window_budget'
                state.update(paused=True, review_required=True, reason=reason)
            else:
                state.update(audio_sha256=fingerprint, geometry=geometry, source_url=context.source_url,
                             request_limit=min(MAX_REQUESTS, context.total_segments * WINDOW_ATTEMPTS))
                cur.execute('SELECT count(*) AS n FROM ops.set_run_leases WHERE set_run_id=%s', (self.run_id,))
                count = cur.fetchone()['n']
                if not count:
                    cur.execute("""INSERT INTO ops.set_run_leases
                      (set_run_id,slot_index,segment_start_index,segment_end_index,status)
                      SELECT %s,mod(ordinality-1, %s)::integer,i,least(i+%s-1,%s),'pending'
                      FROM generate_series(0,%s,%s) WITH ORDINALITY AS series(i,ordinality)""",
                      (self.run_id,max(1,slot_count),max(1,lease_size),context.total_segments-1,
                       context.total_segments-1,max(1,lease_size)))
                cur.execute('SELECT count(*) AS n FROM ops.set_run_leases WHERE set_run_id=%s', (self.run_id,))
                count = cur.fetchone()['n']
            self.save(cur, state)
        if reason:
            raise RecognitionPause(reason)
        return count

    @retry_lock_timeouts
    def state(self):
        with self.locked(lock=False) as (_, row, state):
            self.require_state(state)
            return row['db_now'], state

    def complete(self, cur, state):
        total = state.get('geometry', {}).get('segment_count', 0)
        step = state.get('geometry',{}).get('segment_duration',0)-state.get('geometry',{}).get('segment_overlap',0)
        cur.execute('''SELECT count(*) AS total,count(*) FILTER (WHERE
          segment_index>=0 AND segment_index<%s AND timestamp_seconds=segment_index*%s
          AND raw_data->'shared_recognition'->>'version'='1'
          AND raw_data->'shared_recognition'->>'valid'='true'
          AND raw_data->'shared_recognition'->>'in_flight'='false'
          AND raw_data->'shared_recognition'->'response'->'http_status'='200'::jsonb
          AND coalesce(raw_data->'shared_recognition'->'response'->>'error_type','')=''
          AND raw_data->'shared_recognition'->'response'->'was_rate_limited'='false'::jsonb
          AND raw_data->'shared_recognition'->'response'->'segment_index'=to_jsonb(segment_index)
          AND raw_data->'shared_recognition'->'response'->'timestamp'=to_jsonb(timestamp_seconds)
          AND jsonb_typeof(raw_data->'shared_recognition'->'response'->'raw_data'->'matches')='array'
          AND (NOT (raw_data->'shared_recognition'->'response'->'raw_data' ? 'track')
            OR jsonb_typeof(raw_data->'shared_recognition'->'response'->'raw_data'->'track')='object')
          AND (raw_data->'shared_recognition'->'response'->'raw_data'->'matches'='[]'::jsonb
            OR jsonb_typeof(raw_data->'shared_recognition'->'response'->'raw_data'->'track')='object')
          ) AS valid FROM ops.segment_hits WHERE set_run_id=%s''', (total,step,self.run_id))
        coverage=cur.fetchone()
        return total>0 and coverage['total']==total and coverage['valid']==total

    @retry_lock_timeouts
    def claim_lease(self, worker_name):
        # The lease row is claimed with SKIP LOCKED; reserve() re-checks the
        # budget atomically before any request, so no run lock is needed here.
        with self.locked(lock=False) as (cur,row,state):
            self.require_state(state)
            if state.get('review_required'):
                raise RecognitionPause('recognition_requires_reconciliation')
            reason = budget_reason(state,row['db_now'])
            if reason:
                raise RecognitionPause(reason)
            cur.execute("""SELECT * FROM ops.set_run_leases WHERE set_run_id=%s AND status='pending'
                ORDER BY segment_start_index,id LIMIT 1 FOR UPDATE SKIP LOCKED""",(self.run_id,))
            lease=cur.fetchone()
            if lease:
                cur.execute("""UPDATE ops.set_run_leases SET status='claimed',claimed_by=%s,
                  claimed_at=now(),updated_at=now() WHERE id=%s""",(worker_name,lease['id']))
            return lease

    @retry_lock_timeouts
    def missing_indices(self, lease):
        with self.locked(lock=False) as (cur,_,state):
            self.require_state(state)
            cur.execute("""SELECT segment_index FROM ops.segment_hits WHERE set_run_id=%s
              AND raw_data->'shared_recognition'->>'valid'='true'
              AND segment_index BETWEEN %s AND %s""",
              (self.run_id,lease['segment_start_index'],lease['segment_end_index']))
            valid={r['segment_index'] for r in cur.fetchall()}
            return [i for i in range(lease['segment_start_index'],lease['segment_end_index']+1) if i not in valid]

    # In-flight windows of this run. The counter is exact for continuations
    # begun by this code; the scan covers state written by an older release.
    IN_FLIGHT_SCAN = ("(SELECT count(*)::int FROM ops.segment_hits h WHERE h.set_run_id=r.id "
                      "AND h.raw_data->'shared_recognition'->>'in_flight'='true')")
    def refused(self, cur):
        """Why the atomic admission refused: the same checks on fresh state."""
        cur.execute(f'''SELECT r.source_metadata,extract(epoch FROM clock_timestamp())::float8 AS db_now
          FROM ops.set_runs r WHERE {self.FENCE}
            AND EXISTS (SELECT 1 FROM ops.submissions u WHERE {self.SUBMISSION})''',
                    (self.run_id, self.workflow, self.generation))
        row = cur.fetchone()
        if not row:
            return RecognitionFence('shared_owner_or_scope_changed')
        state = row['source_metadata'].get('shared_recognition') or {}
        try:
            self.require_state(state)
        except RecognitionFence as fence:
            return fence
        reason = budget_reason(state, row['db_now'])
        if reason or state.get('review_required'):
            return RecognitionPause(reason or 'recognition_requires_reconciliation')
        provider = state.get('provider_next_allowed_at', 0)
        if row['db_now'] < provider:
            return CooldownPending(provider - row['db_now'])
        return RecognitionFence('shared_owner_or_scope_changed')

    @retry_lock_timeouts
    def reserve(self, index, lease_id, worker_name):
        """Reserve one actual HTTP attempt; other windows/leases remain concurrent.

        Locks only this lease and window, then counts the request with one
        atomic UPDATE that re-checks the run budget, so slots of the same run
        never queue on a read-modify-write of the run record.
        """
        from recognition_transport import RequestAuthorizationError
        with self.locked(lock=False) as (cur,row,state):
            self.require_state(state)
            reason=budget_reason(state,row['db_now'])
            if reason or state.get('review_required'):
                raise RecognitionPause(reason or 'recognition_requires_reconciliation')
            cur.execute("""SELECT id FROM ops.set_run_leases WHERE id=%s AND set_run_id=%s
              AND status='claimed' AND claimed_by=%s AND %s BETWEEN segment_start_index AND segment_end_index
              FOR UPDATE""",(lease_id,self.run_id,worker_name,index))
            if not cur.fetchone():
                raise RequestAuthorizationError('shared_lease_owner_changed')
            cur.execute('SELECT raw_data FROM ops.segment_hits WHERE set_run_id=%s AND segment_index=%s FOR UPDATE',
                        (self.run_id,index))
            hit=cur.fetchone()
            data=dict((hit['raw_data'] if hit else {}).get('shared_recognition') or {})
            attempts=list(data.get('attempts') or [])
            if data.get('valid') or data.get('in_flight'):
                raise RequestAuthorizationError('shared_window_not_admissible')
            if non_throttle_attempts(attempts)>=WINDOW_ATTEMPTS:
                raise RecognitionPause('window_attempt_budget')
            # A window's cooldown belongs to the lane that earned it. A later job
            # (fresh runner, fresh IP) does not inherit another runner's backoff.
            own = bool(attempts) and attempts[-1].get('owner') == self.identity
            cooldown_until = max(data.get('next_allowed_at',0) if own else 0,
                                 state.get('provider_next_allowed_at',0))
            if row['db_now'] < cooldown_until:
                raise CooldownPending(cooldown_until - row['db_now'])
            # One statement counts the request on the run (atomically, with
            # the budget re-checked) and records this window's reservation, so
            # the run row is locked only for this statement and the commit.
            # An idle peer may have paused before this slot's first request.
            # Actual progress invalidates that provisional no-progress label.
            run_sql,run_params=self.counter_sql([
                ('requests',"({s}->>'requests')::int+1"),
                ('session_requests',"coalesce(({s}->>'session_requests')::int,0)+1"),
                ('in_flight','true'),
                ('in_flight_count',f"coalesce(({{s}}->>'in_flight_count')::int,{self.IN_FLIGHT_SCAN})+1"),
                ('in_flight_until',f"greatest(coalesce(({{s}}->>'in_flight_until')::float8,0),{{now}}+{REQUEST_SECONDS})"),
                ('reason',"CASE WHEN {s}->>'reason'='recognition_no_progress' THEN 'null'::jsonb"
                          " ELSE coalesce({s}->'reason','null'::jsonb) END"),
            ],admit=admit_sql())
            token=str(uuid.uuid4())
            data.update(version=VERSION,policy_version=POLICY_VERSION,valid=False,in_flight=True,attempts=attempts)
            step=state['geometry']['segment_duration']-state['geometry']['segment_overlap']
            cur.execute(f"""WITH run AS ({run_sql})
              INSERT INTO ops.segment_hits (set_run_id,lease_id,segment_index,timestamp_seconds,recognized,raw_data)
              SELECT %s,%s,%s,%s,false,jsonb_build_object('shared_recognition',%s::jsonb||jsonb_build_object(
                'attempts',%s::jsonb||jsonb_build_array(%s::jsonb||jsonb_build_object(
                  'number',(run.state->>'requests')::int,'started_at',run.db_now,
                  'expires_at',run.db_now+{REQUEST_SECONDS}))))
              FROM run
              ON CONFLICT(set_run_id,segment_index)
              DO UPDATE SET lease_id=excluded.lease_id,raw_data=excluded.raw_data
              RETURNING segment_index""",
              (*run_params,self.run_id,lease_id,index,index*step,json.dumps(data),json.dumps(attempts),
               json.dumps(dict(token=token,owner=self.identity,outcome='in_flight'))))
            if cur.fetchone() is None:
                raise self.refused(cur)
            return dict(index=index,token=token,lease_id=str(lease_id),worker_name=worker_name)

    @retry_lock_timeouts
    def finish(self, reservation, result, delay_seconds=0):
        """Settle one reservation: the window row first, then one atomic UPDATE
        of the run's counters (no in-flight scan, no read-modify-write)."""
        with self.locked(lock=False) as (cur,row,state):
            self.require_state(state)
            index=reservation['index']
            if (result.segment_index!=index or result.timestamp!=index*(state['geometry']['segment_duration']-state['geometry']['segment_overlap'])):
                raise RecognitionFence('shared_response_owner_changed')
            cur.execute('SELECT lease_id,raw_data,extract(epoch FROM clock_timestamp())::float8 AS db_now'
                        ' FROM ops.segment_hits WHERE set_run_id=%s AND segment_index=%s FOR UPDATE',
                        (self.run_id,index))
            hit=cur.fetchone()
            if not hit or str(hit['lease_id'])!=reservation['lease_id']:
                raise RecognitionFence('shared_response_reservation_changed')
            now=hit['db_now']
            data=dict(hit['raw_data']['shared_recognition']); attempts=list(data['attempts'])
            if (not data.get('in_flight') or data.get('valid') or attempts[-1]['token']!=reservation['token']
                    or attempts[-1]['owner']!=self.identity):
                raise RecognitionFence('shared_response_reservation_changed')
            valid=valid_result(result)
            diagnostic=dict(http_status=result.http_status,error_type=result.error_type,
                was_rate_limited=result.was_rate_limited,retry_after_seconds=result.retry_after_seconds,
                retry_after_format=result.retry_after_format)
            attempts[-1].update(finished_at=now,outcome='valid' if valid else 'failed',diagnostic=diagnostic)
            changes=[]
            params=[]
            if result.http_status == 429:
                changes.append(('throttle_requests',"coalesce(({s}->>'throttle_requests')::int,0)+1"))
                # Lane-isolated exponential backoff: count only this job's own
                # consecutive 429s on the window, never another runner's.
                # Throttle passes (GitHub runners) keep the lane's own step
                # instead: 60 s after each of up to 5 tries, then back of the
                # batch, due again 60 s later, and the tries start over.
                if not Config.THROTTLE_PASS_LADDER_SECONDS:
                    mine = [a for a in attempts if a.get('owner') == self.identity]
                    delay_seconds = max(delay_seconds, throttle_delay(throttle_streak(mine), result.retry_after_seconds))
                if Config.SHARED_PROVIDER_COOLDOWN:
                    changes.append(('provider_next_allowed_at',
                                    "greatest(coalesce(({s}->>'provider_next_allowed_at')::float8,0),{now}+%s::float8)"))
                    params.append(delay_seconds)
            delay=max(0,delay_seconds,result.retry_after_seconds or 0) if not valid else 0
            data.update(valid=valid,in_flight=False,attempts=attempts,next_allowed_at=now+delay)
            if valid: data['response']=asdict(result)
            cur.execute("""UPDATE ops.segment_hits SET recognized=%s,track_title=%s,artist=%s,
              shazam_track_id=%s,raw_data=%s::jsonb WHERE set_run_id=%s AND segment_index=%s""",
              (bool(valid and result.recognized),result.track_title if valid else None,
               result.artist if valid else None,result.shazam_track_id if valid else None,
               json.dumps({'shared_recognition':data}),self.run_id,index))
            # This window's row above is already settled, so the scan fallback
            # counts the others; the counter subtracts this reservation.
            left=(f"CASE WHEN {{s}}->>'in_flight_count' IS NULL THEN {self.IN_FLIGHT_SCAN}"
                  f" ELSE greatest(({{s}}->>'in_flight_count')::int-1,0) END")
            # A throttle stays on its window and lane: the run's next_allowed_at
            # is no longer pushed back, so one runner's 429 never parks the set
            # or delays the other runners.
            changes+=[('in_flight_count',left),('in_flight',f"{left}>0"),
                      ('in_flight_until',f"CASE WHEN {left}>0 THEN coalesce(({{s}}->>'in_flight_until')::float8,0) ELSE 0 END")]
            reason=None
            if result.retry_after_format=='invalid':
                reason='retry_after_needs_review';changes.append(('review_required','true'))
            if non_throttle_attempts(attempts)>=WINDOW_ATTEMPTS and not valid: reason='window_attempt_budget'
            if reason:
                changes+=[('paused','true'),('reason','%s::text')];params.append(reason)
            if self.counter_update(cur,changes,params=params) is None:
                raise RecognitionFence('shared_owner_or_scope_changed')
            return RetryDirective(delay)

    @retry_lock_timeouts
    def settle_lease(self, lease, worker_name):
        # Only the claiming worker settles its lease, after its own finishes.
        with self.locked(lock=False) as (cur,_,state):
            self.require_state(state)
            cur.execute("""SELECT count(*) AS n FROM ops.segment_hits WHERE set_run_id=%s
              AND segment_index BETWEEN %s AND %s AND raw_data->'shared_recognition'->>'valid'='true'
              AND raw_data->'shared_recognition'->>'in_flight'='false'""",
              (self.run_id,lease['segment_start_index'],lease['segment_end_index']))
            complete=cur.fetchone()['n']==lease['segment_end_index']-lease['segment_start_index']+1
            cur.execute("""UPDATE ops.set_run_leases SET status=%s,claimed_by=null,claimed_at=null,
              completed_at=CASE WHEN %s THEN now() ELSE null END,updated_at=now()
              WHERE id=%s AND set_run_id=%s AND claimed_by=%s AND status='claimed'""",
              ('completed' if complete else 'failed',complete,lease['id'],self.run_id,worker_name))
            return complete

    @retry_lock_timeouts
    def pause(self, reason, *, wait=0):
        with self.locked() as (cur,row,state):
            self.require_state(state)
            if self.complete(cur,state):
                state.update(paused=False,reason=None)
            else:
                # Other slots may still be making legitimate concurrent requests.
                # Their in-flight evidence is not an error; finalization waits for
                # the workflow and separately fences any genuinely unknown result.
                if (reason in ('workflow_time_budget','recognition_retry_pending','cooldown_pending')
                        and state.get('session_requests',0) == 0
                        and state.get('next_allowed_at',0) <= row['db_now']):
                    # SDK/extraction failures before HTTP reserve cannot earn
                    # unlimited continuation just by returning an invalid result.
                    reason = 'recognition_no_progress'
                    state['reason'] = None
                if effective_requests(state) < state['request_limit']:
                    if reason == 'lifetime_request_budget': reason = 'recognition_retry_pending'
                    if state.get('reason') == 'lifetime_request_budget': state['reason'] = None
                state.update(paused=True,reason=state.get('reason') or reason,
                             next_allowed_at=max(state['next_allowed_at'],row['db_now']+wait))
                if reason in ('prepared_audio_changed','retry_after_needs_review'):
                    state['review_required']=True
            self.save(cur,state)


async def recognize_continuation(store, context, *, check_active, slot_index=0):
    """Production lease fanout and shared recognition engine; durable evidence only."""
    from track_recognizer import TrackRecognizer
    from worker.pipeline.recognize import recognize_segment_range
    _,state=store.state()
    if (audio_fingerprint(context.audio_file)!=state.get('audio_sha256')
            or state.get('geometry')!=dict(segment_duration=Config.SEGMENT_DURATION,
                segment_overlap=Config.SEGMENT_OVERLAP,segment_count=context.total_segments)):
        store.pause('prepared_audio_changed');raise RecognitionPause('prepared_audio_changed')
    worker_name=f'{store.identity}:slot-{slot_index}:{uuid.uuid4()}'
    completed=recognized=0
    reason='workflow_time_budget'
    lease=None
    recognizer=None
    ladder=Config.THROTTLE_PASS_LADDER_SECONDS
    reserved=0
    def reserve(segment,lease_id):
        nonlocal reserved
        ticket=store.reserve(segment['index'],lease_id,worker_name)
        reserved+=1
        return ticket
    def received(result):
        nonlocal recognized
        if valid_result(result): recognized+=int(result.recognized)
    try:
        while True:
            check_active()
            lease=store.claim_lease(worker_name)
            if not lease: break
            now,state=store.state()
            remaining=state['session_started']+WORKFLOW_SECONDS-now
            deadline=time.monotonic()+max(0,remaining-REQUEST_SECONDS)
            recognizer=TrackRecognizer(
                before_attempt=lambda segment,lease_id=lease['id']:reserve(segment,lease_id),
                on_attempt=lambda result,ticket,delay:store.finish(ticket,result,delay),
                max_retry_seconds=max(0,remaining-REQUEST_SECONDS),
                continuation_deadline=deadline,
                throttle_ladder=ladder)
            # Retain every completed window, including holes within an old lease.
            # With throttle passes, a window still throttled after its waits goes
            # to the back of the batch: the next pass retries every window still
            # missing, each from the first wait, until the batch is done or the
            # job deadline. No round cap. A pass that sends no request (run
            # paused, budget spent, no time left) ends the lane's work on it.
            passes=0
            while True:
                missing=store.missing_indices(lease)
                if not missing or (passes and not ladder) or time.monotonic()>=deadline:
                    break
                before=reserved
                ranges=[]
                for index in missing:
                    if ranges and index==ranges[-1][1]+1: ranges[-1]=(ranges[-1][0],index)
                    else: ranges.append((index,index))
                for start,end in ranges:
                    await recognize_segment_range(context,start_index=start,end_index=end,
                                                   on_result=received,recognizer=recognizer)
                passes+=1
                check_active()
                if reserved==before:
                    break
            if not store.settle_lease(lease,worker_name):
                reason='recognition_retry_pending';break
            completed+=1
            await recognizer.close();recognizer=None
    except RequestDeferred as exc:
        reason=str(exc)
    except asyncio.CancelledError:
        reason='cancelled_or_interrupted';raise
    except Exception:
        reason='worker_or_storage_error';raise
    finally:
        try:
            if recognizer is not None: await recognizer.close()
        finally:
            try:
                if lease: store.settle_lease(lease,worker_name)
                store.pause(reason)
            except RecognitionFence: pass
    return dict(lease_count=completed,recognized_count=recognized)
