"""The worker retries only the connect step, never a statement."""

from __future__ import annotations

import unittest
from unittest import mock

from psycopg import OperationalError

from worker import db


class FakeCursor:
    def __init__(self, log):
        self.log = log

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def execute(self, query, params=()):
        self.log.append(query)


class FakeConn:
    def __init__(self, log):
        self.log = log

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def cursor(self):
        return FakeCursor(self.log)


class ConnectRetryTests(unittest.TestCase):
    def setUp(self):
        for patcher in (
            mock.patch.object(db.time, "sleep", lambda s: None),
            mock.patch.object(db, "_database_url", lambda: "postgresql://example.invalid/db"),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def _connect(self, fn):
        patcher = mock.patch.object(db, "pg_connect", fn)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_connect_retries_then_runs_statement_once(self):
        log: list[str] = []
        calls = {"n": 0}

        def flaky_connect(url, **kwargs):
            calls["n"] += 1
            self.assertEqual(kwargs["connect_timeout"], 10)
            self.assertEqual(kwargs["keepalives"], 1)
            if calls["n"] < 3:
                raise OperationalError("connection timeout expired")
            return FakeConn(log)

        self._connect(flaky_connect)
        db.execute("SELECT 1")
        self.assertEqual(calls["n"], 3)
        self.assertEqual(log, ["SELECT 1"])

    def test_connect_gives_up_after_three_attempts(self):
        calls = {"n": 0}

        def down(url, **kwargs):
            calls["n"] += 1
            raise OperationalError("could not connect")

        self._connect(down)
        with self.assertRaises(OperationalError):
            db.execute("SELECT 1")
        self.assertEqual(calls["n"], 3)

    def test_statement_error_is_not_retried(self):
        calls = {"n": 0}

        class Boom(FakeCursor):
            def execute(self, query, params=()):
                raise OperationalError("server closed the connection unexpectedly")

        class Conn(FakeConn):
            def cursor(self):
                return Boom(self.log)

        def ok(url, **kwargs):
            calls["n"] += 1
            return Conn([])

        self._connect(ok)
        with self.assertRaises(OperationalError):
            db.execute("UPDATE x SET y = 1")
        self.assertEqual(calls["n"], 1)


if __name__ == "__main__":
    unittest.main()
