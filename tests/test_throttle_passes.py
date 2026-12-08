"""Throttle passes (GitHub runners): up to 5 tries 60 s apart, then back of the batch.

Offline only: the provider call, extraction and store are synthetic.
"""
import asyncio
from contextlib import ExitStack
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch
from config import Config
from worker.jobs.shared_recognition import (recognize_continuation, audio_fingerprint,
    valid_result, REQUEST_SECONDS)
from worker.pipeline.models import Recognition

LADDER = (60.0, 60.0, 60.0, 60.0, 60.0)


def throttled(i=0):
    return Recognition(i * 15, None, None, None, None, False, i, was_rate_limited=True,
                       error_type='RateLimited', http_status=429)


def matched(i=0):
    return Recognition(i * 15, None, None, None, {'matches': []}, False, i, http_status=200)


class RecognizerLadderTests(unittest.IsolatedAsyncioTestCase):
    def recognizer(self, outcomes, **kwargs):
        from track_recognizer import TrackRecognizer
        seen = []
        rec = TrackRecognizer(quiet=True, max_retry_seconds=100000,
                              on_attempt=lambda r, t, d: seen.append(d), **kwargs)
        rec.before_attempt = None
        results = iter(outcomes)

        async def recognize_segment(segment):
            rec._attempt_context.get()['attempted'] = True
            return next(results)
        rec.recognize_segment = recognize_segment
        return rec, seen

    async def run_with_sleeps(self, rec):
        sleeps = []

        async def fake_sleep(seconds):
            sleeps.append(seconds)
        with patch('track_recognizer.asyncio.sleep', fake_sleep), patch.object(Config, 'BASE_DELAY', 0):
            out = await rec.recognize_segment_with_backoff({'index': 0, 'timestamp': 0, 'file': Path('/x')})
        return out, [s for s in sleeps if s]

    async def test_five_tries_60s_apart_then_back_of_batch(self):
        rec, seen = self.recognizer([throttled()] * 6, throttle_ladder=LADDER, throttle_jitter=10)
        out, sleeps = await self.run_with_sleeps(rec)
        # Five tries, four in-place waits, then back of the batch.
        self.assertEqual(len(seen), 5)
        self.assertEqual(len(sleeps), 4)
        for slept in sleeps:
            self.assertTrue(60 <= slept <= 70, slept)
        # The last wait becomes the window's cooldown before the next pass.
        self.assertEqual(seen[:4], sleeps)
        self.assertTrue(60 <= seen[4] <= 70, seen[4])
        # Unfinished and never a no-match.
        self.assertEqual(out.http_status, 429)
        self.assertFalse(valid_result(out))
        self.assertEqual(rec.throttle_deferrals, 1)
        # The wait is the window's own; the lane's other request is not paused.
        self.assertEqual(rec._quota_cooldown_until, 0)

    async def test_success_after_waits_returns_result(self):
        rec, _ = self.recognizer([throttled(), throttled(), matched()], throttle_ladder=LADDER,
                                 throttle_jitter=0)
        out, sleeps = await self.run_with_sleeps(rec)
        self.assertEqual(sleeps, [60.0, 60.0])
        self.assertTrue(valid_result(out))
        self.assertEqual(rec.throttle_deferrals, 0)

    async def test_retry_after_longer_than_step_is_honored(self):
        slow = Recognition(0, None, None, None, None, False, 0, was_rate_limited=True,
                           error_type='RateLimited', http_status=429, retry_after_seconds=300,
                           retry_after_format='delta_seconds')
        rec, _ = self.recognizer([slow, matched()], throttle_ladder=LADDER, throttle_jitter=0)
        _, sleeps = await self.run_with_sleeps(rec)
        self.assertEqual(sleeps, [300])

    async def test_without_ladder_keeps_doubling_lane_cooldown(self):
        rec, seen = self.recognizer([throttled()])
        rec.max_retry_seconds = 30  # the 60 s step is past the deadline: return now
        out, _ = await self.run_with_sleeps(rec)
        self.assertFalse(valid_result(out))
        self.assertEqual(seen, [60])
        self.assertGreater(rec._quota_cooldown_until, 0)
        self.assertEqual(rec.throttle_deferrals, 0)


class ContinuationPassTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        stack = ExitStack(); self.addCleanup(stack.close)
        stack.enter_context(patch('socket.socket.connect', side_effect=AssertionError('NETWORK FORBIDDEN')))
        stack.enter_context(patch('socket.getaddrinfo', side_effect=AssertionError('DNS FORBIDDEN')))
        tmp = stack.enter_context(TemporaryDirectory())
        p = Path(tmp) / 'synthetic'; p.write_bytes(b'offline fixture')
        self.context = SimpleNamespace(audio_file=p, total_segments=3)
        self.saved = dict(created_at=100, continuations=1, requests=0, request_limit=100,
                          session_started=100, session_requests=0, audio_sha256=audio_fingerprint(p),
                          geometry=dict(segment_duration=Config.SEGMENT_DURATION,
                                        segment_overlap=Config.SEGMENT_OVERLAP, segment_count=3))
        self.lease = {'id': 'lease', 'segment_start_index': 0, 'segment_end_index': 2}
        self.missing = [[0, 1, 2], [1], [1], []]
        self.store = SimpleNamespace(identity='9001:1', state=lambda: (150, self.saved),
            claim_lease=Mock(side_effect=[self.lease, None]),
            missing_indices=Mock(side_effect=lambda lease: self.missing.pop(0) if len(self.missing) > 1 else self.missing[0]),
            reserve=Mock(return_value='ticket'), finish=Mock(),
            settle_lease=Mock(side_effect=lambda lease, worker: not self.missing[0]),
            pause=Mock())
        self.transport = SimpleNamespace(close=AsyncMock())
        self.factory = stack.enter_context(patch('track_recognizer.TrackRecognizer', return_value=self.transport))
        self.extract = stack.enter_context(patch('worker.pipeline.recognize.recognize_segment_range',
                                                 new_callable=AsyncMock))
        self.ranges = []

        async def extract(context, start_index, end_index, on_result, recognizer):
            self.ranges.append((start_index, end_index))
            hooks = self.factory.call_args.kwargs
            for i in range(start_index, end_index + 1):
                hooks['before_attempt']({'index': i})
            return []
        self.extract.side_effect = extract

    async def test_throttled_window_goes_to_back_and_is_retried_each_pass(self):
        with patch.object(Config, 'THROTTLE_PASS_LADDER_SECONDS', LADDER):
            counts = await recognize_continuation(self.store, self.context, check_active=lambda: None)
        self.assertEqual(self.ranges, [(0, 2), (1, 1), (1, 1)])
        self.assertEqual(self.factory.call_args.kwargs['throttle_ladder'], LADDER)
        self.assertEqual(counts['lease_count'], 1)
        self.store.pause.assert_called_with('workflow_time_budget')

    async def test_without_ladder_one_pass_then_hand_off(self):
        with patch.object(Config, 'THROTTLE_PASS_LADDER_SECONDS', ()):
            await recognize_continuation(self.store, self.context, check_active=lambda: None)
        self.assertEqual(self.ranges, [(0, 2)])
        self.store.pause.assert_called_with('recognition_retry_pending')

    async def test_pass_without_any_request_stops_instead_of_spinning(self):
        self.missing = [[1]]
        async def no_request(context, start_index, end_index, on_result, recognizer):
            self.ranges.append((start_index, end_index))
            return []
        self.extract.side_effect = no_request
        with patch.object(Config, 'THROTTLE_PASS_LADDER_SECONDS', LADDER):
            await recognize_continuation(self.store, self.context, check_active=lambda: None)
        self.assertEqual(self.ranges, [(1, 1)])
        # Finished windows are kept: the lease is settled (failed) for requeue.
        self.store.settle_lease.assert_called()
        self.store.pause.assert_called_with('recognition_retry_pending')

    async def test_job_deadline_ends_passes_and_requeues_unfinished_batch(self):
        self.missing = [[1]]
        # Leave about 0.05 s before the job deadline; each pass takes 0.03 s.
        from worker.jobs import shared_recognition as sr
        self.saved['session_started'] = 150 - sr.WORKFLOW_SECONDS + REQUEST_SECONDS + 0.05
        async def slow(context, start_index, end_index, on_result, recognizer):
            self.ranges.append((start_index, end_index))
            self.factory.call_args.kwargs['before_attempt']({'index': start_index})
            await asyncio.sleep(0.03)
            return []
        self.extract.side_effect = slow
        with patch.object(Config, 'THROTTLE_PASS_LADDER_SECONDS', LADDER):
            await recognize_continuation(self.store, self.context, check_active=lambda: None)
        self.assertEqual(self.ranges, [(1, 1), (1, 1)])
        self.store.settle_lease.assert_called()
        self.store.pause.assert_called_with('recognition_retry_pending')


if __name__ == '__main__':
    unittest.main()
