"""The worker retries only the connect step, never a statement."""

from __future__ import annotations

from contextlib import contextmanager

import pytest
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


@pytest.fixture(autouse=True)
def _no_sleep(monkeypatch):
    monkeypatch.setattr(db.time, "sleep", lambda s: None)
    monkeypatch.setattr(db, "_database_url", lambda: "postgresql://example.invalid/db")


def test_connect_retries_then_runs_statement_once(monkeypatch):
    log: list[str] = []
    calls = {"n": 0}

    def flaky_connect(url, **kwargs):
        calls["n"] += 1
        assert kwargs["connect_timeout"] == 10
        assert kwargs["keepalives"] == 1
        if calls["n"] < 3:
            raise OperationalError("connection timeout expired")
        return FakeConn(log)

    monkeypatch.setattr(db, "pg_connect", flaky_connect)
    db.execute("SELECT 1")
    assert calls["n"] == 3
    assert log == ["SELECT 1"]


def test_connect_gives_up_after_three_attempts(monkeypatch):
    calls = {"n": 0}

    def down(url, **kwargs):
        calls["n"] += 1
        raise OperationalError("could not connect")

    monkeypatch.setattr(db, "pg_connect", down)
    with pytest.raises(OperationalError):
        db.execute("SELECT 1")
    assert calls["n"] == 3


def test_statement_error_is_not_retried(monkeypatch):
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

    monkeypatch.setattr(db, "pg_connect", ok)
    with pytest.raises(OperationalError):
        db.execute("UPDATE x SET y = 1")
    assert calls["n"] == 1
