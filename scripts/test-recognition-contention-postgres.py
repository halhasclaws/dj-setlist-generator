"""Many recognize slots on ONE run, real PostgreSQL, a slow (loaded) worker host.

Reproduces the D06 failure: every slot's store call serialized on the run's
ops.set_runs row, so with ~14 slots the waits passed lock_timeout (5 s) and
statement_timeout (15 s) and slots died with RecognitionFence('shared_storage_error').

Each slot follows recognize_continuation's real store call sequence (claim_lease,
state, missing_indices, reserve/finish per window, settle_lease) with a valid
synthetic provider answer, and production timeouts. A client-side pause after
every statement stands in for a loaded host (slow round trips while a
transaction holds its locks). Then it checks exact accounting: one request per
window, every window valid, nothing left in flight.

RECOGNITION_TEST_PG_BIN must name trusted PostgreSQL binaries. Own empty cluster,
private Unix socket, synthetic data only; never reads a database URL.
Tunables: CONTENTION_SLOTS (14), CONTENTION_WINDOWS (56), CONTENTION_LATENCY (0.05 s).
"""
from contextlib import contextmanager
from pathlib import Path
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import psycopg
from psycopg.rows import dict_row
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from worker.jobs.shared_recognition import RecognitionStore, RecognitionFence, RecognitionPause
from worker.pipeline.models import Recognition

ROOT = Path(__file__).resolve().parents[1]
BIN = Path(os.environ['RECOGNITION_TEST_PG_BIN']).resolve()
RUN = 'a0000000-0000-4000-8000-000000000020'
SUB = '30000000-0000-4000-8000-000000000002'
SLOTS = int(os.getenv('CONTENTION_SLOTS', '14'))
WINDOWS = int(os.getenv('CONTENTION_WINDOWS', '56'))
LATENCY = float(os.getenv('CONTENTION_LATENCY', '0.05'))
LEASE = 4
STEP = 15


class SlowCursor:
    """Pause after each statement, as a busy worker process would."""

    def __init__(self, cursor):
        self.cursor = cursor

    def __getattr__(self, name):
        return getattr(self.cursor, name)

    def __enter__(self):
        self.cursor.__enter__()
        return self

    def __exit__(self, *args):
        return self.cursor.__exit__(*args)

    def execute(self, query, params=()):
        self.cursor.execute(query, params)
        time.sleep(LATENCY)
        return self


class SlowConnection:
    def __init__(self, conn):
        self.conn = conn

    def __getattr__(self, name):
        return getattr(self.conn, name)

    def cursor(self):
        return SlowCursor(self.conn.cursor())


class ContentionTests(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory(prefix='recognition-contention-')
        cls.socket = Path(cls.temp.name)
        cls.data = cls.socket / 'data'
        subprocess.run([str(BIN / 'initdb'), '-D', str(cls.data), '-A', 'trust', '--no-locale', '-E', 'UTF8'],
                       check=True, capture_output=True)
        cls.started = False
        cls.addClassCleanup(cls.stop)
        subprocess.run([str(BIN / 'pg_ctl'), '-D', str(cls.data), '-l', str(cls.socket / 'server.log'), '-o',
                        f"-F -k {cls.socket} -c listen_addresses='' -p 55441 -c max_connections=60", '-w', 'start'],
                       check=True, capture_output=True)
        cls.started = True
        with cls.connect() as c:
            c.execute('CREATE ROLE set_list_worker')
            crypto = c.execute("SELECT 1 FROM pg_available_extensions WHERE name='pgcrypto'").fetchone()
            for file in sorted((ROOT / 'drizzle/migrations').glob('[0-9]*.sql')):
                sql = file.read_text()
                if not crypto:
                    sql = 'SET check_function_bodies = off;\n' + sql.replace('CREATE EXTENSION IF NOT EXISTS pgcrypto;', '')
                c.execute(sql)

    @classmethod
    def connect(cls):
        return psycopg.connect(host=str(cls.socket), port=55441, dbname='postgres', autocommit=True,
                               row_factory=dict_row)

    @classmethod
    def stop(cls):
        if cls.started:
            subprocess.run([str(BIN / 'pg_ctl'), '-D', str(cls.data), '-m', 'immediate', '-w', 'stop'],
                           check=True, capture_output=True)
        cls.temp.cleanup()

    def fixture(self):
        with self.connect() as c:
            c.execute("INSERT INTO authn.users(id,email) VALUES('synthetic-owner','owner@example.invalid') ON CONFLICT DO NOTHING")
            now = c.execute('SELECT extract(epoch FROM clock_timestamp())::float8 AS now').fetchone()['now']
            state = dict(version=1, policy_version=3, owner='9001:1', created_at=now, deadline=now + 7 * 86400,
                         continuations=1, requests=0, throttle_requests=0, session_started=now,
                         session_requests=0, next_allowed_at=0, provider_next_allowed_at=0,
                         consecutive_limits=0, in_flight=False, in_flight_until=0, in_flight_count=0,
                         paused=False, review_required=False, used_owners=['9001:1'],
                         request_limit=WINDOWS * 8,
                         geometry=dict(segment_duration=30, segment_overlap=15, segment_count=WINDOWS))
            c.execute("INSERT INTO ops.submissions(id,requested_by,mode,status,visibility) "
                      "VALUES(%s,'synthetic-owner','set','running','public')", (SUB,))
            metadata = dict(active_workflow_run_id='9001', dispatch_generation='g', shared_recognition=state,
                            # The D06 runs carry a ~27 KB rerun snapshot in the same record.
                            rerun_snapshot=[dict(entry=i, title='x' * 200) for i in range(120)])
            c.execute("INSERT INTO ops.set_runs(id,submission_id,requested_by,status,stage,source_url,"
                      "publication_visibility,source_metadata) VALUES(%s,%s,'synthetic-owner','recognizing',"
                      "'recognizing','local:synthetic','public',%s::jsonb)", (RUN, SUB, json.dumps(metadata)))
            c.execute("""INSERT INTO ops.set_run_leases(set_run_id,slot_index,segment_start_index,segment_end_index,status)
              SELECT %s,0,i,least(i+%s-1,%s),'pending' FROM generate_series(0,%s,%s) AS i""",
                      (RUN, LEASE, WINDOWS - 1, WINDOWS - 1, LEASE))

        @contextmanager
        def connect():
            with self.connect() as conn:
                yield SlowConnection(conn)
        return RecognitionStore(RUN, workflow_id='9001', attempt='1', generation='g', connect=connect)

    def slot(self, store, n, errors, counts):
        worker = f'9001:1:slot-{n}'
        try:
            while True:
                lease = store.claim_lease(worker)
                if not lease:
                    return
                store.state()
                for index in store.missing_indices(lease):
                    ticket = store.reserve(index, lease['id'], worker)
                    result = Recognition(index * STEP, None, None, None, {'matches': []}, False, index, http_status=200)
                    store.finish(ticket, result)
                    counts[n] += 1
                store.settle_lease(lease, worker)
        except (RecognitionFence, RecognitionPause) as error:
            errors.append(f'slot {n}: {error}')

    def test_many_slots_one_run_no_storage_errors_exact_accounting(self):
        store = self.fixture()
        errors, counts = [], [0] * SLOTS
        threads = [threading.Thread(target=self.slot, args=(store, n, errors, counts)) for n in range(SLOTS)]
        started = time.monotonic()
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        elapsed = time.monotonic() - started
        print(f'{SLOTS} slots, {WINDOWS} windows, {LATENCY*1000:.0f} ms/statement: {elapsed:.1f} s, '
              f'{len(errors)} slot deaths {sorted(set(e.split(": ",1)[1] for e in errors))}', flush=True)
        self.assertEqual(errors, [])
        with self.connect() as c:
            state = c.execute('SELECT source_metadata->\'shared_recognition\' AS s FROM ops.set_runs WHERE id=%s',
                              (RUN,)).fetchone()['s']
            hits = c.execute("""SELECT count(*) AS n,
                count(*) FILTER (WHERE raw_data->'shared_recognition'->>'valid'='true') AS valid,
                count(*) FILTER (WHERE raw_data->'shared_recognition'->>'in_flight'='true') AS flying,
                count(DISTINCT raw_data->'shared_recognition'->'attempts'->-1->'number') AS numbers
                FROM ops.segment_hits WHERE set_run_id=%s""", (RUN,)).fetchone()
            leases = c.execute("SELECT count(*) FILTER (WHERE status='completed') AS done FROM ops.set_run_leases "
                               "WHERE set_run_id=%s", (RUN,)).fetchone()['done']
        self.assertEqual(sum(counts), WINDOWS)
        self.assertEqual(state['requests'], WINDOWS)
        self.assertEqual(state['session_requests'], WINDOWS)
        self.assertEqual(hits, dict(n=WINDOWS, valid=WINDOWS, flying=0, numbers=WINDOWS))
        self.assertIs(state['in_flight'], False)
        self.assertEqual(state.get('in_flight_count', 0), 0)
        self.assertEqual(state['in_flight_until'], 0)
        self.assertEqual(leases, -(-WINDOWS // LEASE))


if __name__ == '__main__':
    unittest.main(verbosity=2)
