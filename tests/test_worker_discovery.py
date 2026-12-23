"""Exercise discovery orchestration without provider or database side effects."""
import unittest
from contextlib import ExitStack
from types import SimpleNamespace
from unittest.mock import patch
from worker.jobs import discover_artist as job
from config import Config

class _JobTestBase(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.mocks = {}
        for name in ['fetch_one', 'execute', 'insert_worker_event', 'mark_submission',
                     'finalize_submission_from_runs', '_dispatch_pending', 'ArtistManager',
                     'DjSetDiscoverer', 'resolve_canonical_source_url', 'json_value', 'fetch_all']:
            self.mocks[name] = self.stack.enter_context(patch.object(job, name))
        self.mocks['resolve_canonical_source_url'].side_effect = lambda url: url
        self.mocks['json_value'].side_effect = lambda value: value
        self.mocks['fetch_all'].return_value = []
        self.stack.enter_context(patch.object(Config, 'DISCOVERY_AI_REVIEW', 'off'))
        self.mocks['fetch_one'].side_effect = [
            {'id': 'submission', 'artist_name': 'Test DJ', 'artist_aliases': ['Alias'], 'max_sets_override': 1},
            {'count': 1},
        ]
        self.original_limit = Config.MAX_SETS_PER_ARTIST


class DiscoveryJobTests(_JobTestBase):
    def test_discovery_queues_then_dispatches_and_restores_limit(self):
        candidate = SimpleNamespace(url='https://soundcloud.com/test/set', platform='soundcloud',
            title='Test set', duration_minutes=30, event=None, year=None, source_links=[])
        def discover():
            self.assertEqual(Config.MAX_SETS_PER_ARTIST, 1)
            return [candidate]
        self.mocks['DjSetDiscoverer'].return_value.discover.side_effect = discover
        job.run('submission', requester_is_admin=True)
        statements = [call.args[0] for call in self.mocks['execute'].call_args_list]
        self.assertTrue(any('insert into ops.set_runs' in sql and 'not exists' in sql for sql in statements))
        self.mocks['_dispatch_pending'].assert_called_once()
        self.assertEqual(Config.MAX_SETS_PER_ARTIST, self.original_limit)

    def test_empty_discovery_fails_without_dispatch(self):
        self.mocks['DjSetDiscoverer'].return_value.discover.return_value = []
        job.run('submission', requester_is_admin=True)
        self.mocks['mark_submission'].assert_called_with('submission', status='failed', error_summary='No DJ sets discovered')
        self.mocks['_dispatch_pending'].assert_not_called()
        self.assertEqual(Config.MAX_SETS_PER_ARTIST, self.original_limit)

    def test_provider_failure_records_failure_and_restores_limit(self):
        self.mocks['DjSetDiscoverer'].return_value.discover.side_effect = RuntimeError('provider unavailable')
        with self.assertRaisesRegex(RuntimeError, 'provider unavailable'):
            job.run('submission', requester_is_admin=True)
        self.mocks['mark_submission'].assert_called_with('submission', status='failed', error_summary='provider unavailable')
        self.mocks['_dispatch_pending'].assert_not_called()
        self.assertEqual(Config.MAX_SETS_PER_ARTIST, self.original_limit)

    def test_already_published_discovery_finishes_without_new_dispatch(self):
        self.mocks['fetch_one'].side_effect = [
            {'id':'submission','artist_name':'Test DJ','artist_aliases':[],'max_sets_override':1}, {'count':0}]
        self.mocks['DjSetDiscoverer'].return_value.discover.return_value = [SimpleNamespace(
            url='https://soundcloud.com/test/set', platform='soundcloud', title='Test set',
            duration_minutes=30, event=None, year=None, source_links=[])]
        job.run('submission', requester_is_admin=True)
        self.mocks['finalize_submission_from_runs'].assert_called_once_with('submission')
        self.mocks['_dispatch_pending'].assert_not_called()


def _set(url, title='Test set'):
    return SimpleNamespace(url=url, platform='soundcloud', title=title, duration_minutes=60,
                           event='Test DJ', year='2024', source_links=[])


class DiscoveryFilterTests(_JobTestBase):
    """Skip list and AI review, with the database and the claude CLI stubbed."""

    def queued_urls(self):
        return [call.args[1][0] for call in self.mocks['execute'].call_args_list
                if 'insert into ops.set_runs' in call.args[0]]

    def dropped(self):
        return [(call.args[1][1], call.args[1][5], call.args[1][6]) for call in self.mocks['execute'].call_args_list
                if 'rejection_reason' in call.args[0]]

    def test_previously_cancelled_source_is_skipped(self):
        self.mocks['fetch_all'].return_value = [
            {'source_url': 'https://soundcloud.com/x/wrong', 'status': 'cancelled', 'set_title': 'Wrong', 'source_metadata': {}},
            {'source_url': 'https://soundcloud.com/x/retried', 'status': 'cancelled', 'set_title': 'R', 'source_metadata': {}},
            {'source_url': 'https://soundcloud.com/x/retried', 'status': 'completed', 'set_title': 'R', 'source_metadata': {}},
        ]
        self.mocks['DjSetDiscoverer'].return_value.discover.return_value = [
            _set('https://soundcloud.com/x/wrong'), _set('https://soundcloud.com/x/new'), _set('https://soundcloud.com/x/retried')]
        job.run('submission', requester_is_admin=True)
        # 'retried' completed later, so it is already in the archive and not queued again.
        self.assertEqual(['https://soundcloud.com/x/new'], self.queued_urls())
        self.assertEqual([('https://soundcloud.com/x/wrong', 'skipped', 'cancelled in an earlier discovery')], self.dropped())

    def test_refresh_leaves_out_sets_already_processed_before_review(self):
        Verdict = job.discovery_review.Verdict
        self.mocks['fetch_all'].return_value = [
            {'source_url': 'https://soundcloud.com/x/old', 'status': 'completed', 'set_title': 'Old', 'visibility': 'public',
             'source_metadata': {'source_links': [{'url': 'https://www.youtube.com/watch?v=oldmirror'}]}},
        ]
        mirror = _set('https://www.youtube.com/watch?v=other')
        mirror.source_links = [{'url': 'https://www.youtube.com/watch?v=oldmirror', 'platform': 'youtube'}]
        self.mocks['DjSetDiscoverer'].return_value.discover.return_value = [
            _set('https://soundcloud.com/x/old'), mirror, _set('https://soundcloud.com/x/fresh')]
        with patch.object(Config, 'DISCOVERY_AI_REVIEW', 'auto'), \
             patch.object(job.discovery_review, 'available', return_value=True), \
             patch.object(job.discovery_review, 'can_run', return_value=True), \
             patch.object(job.discovery_review, 'build_profile', return_value={'profile': 'p', 'namesakes': []}), \
             patch.object(job.discovery_review, 'review', return_value=[Verdict('keep', 'set', 'ok')]) as review:
            job.run('submission', requester_is_admin=True)
        reviewed = [c.url for c in review.call_args.args[2]]
        self.assertEqual(['https://soundcloud.com/x/fresh'], reviewed)
        self.assertEqual(['https://soundcloud.com/x/fresh'], self.queued_urls())

    def test_refresh_with_nothing_new_completes_instead_of_failing(self):
        self.mocks['fetch_all'].return_value = [
            {'source_url': 'https://soundcloud.com/x/old', 'status': 'completed', 'set_title': 'Old',
             'visibility': 'public', 'source_metadata': {}},
        ]
        self.mocks['DjSetDiscoverer'].return_value.discover.return_value = [_set('https://soundcloud.com/x/old')]
        job.run('submission', requester_is_admin=True)
        self.mocks['mark_submission'].assert_called_with('submission', status='completed')
        events = [call.kwargs.get('event_type') for call in self.mocks['insert_worker_event'].call_args_list]
        self.assertIn('submission.discovery.no_new_sets', events)
        self.assertEqual([], self.queued_urls())
        self.mocks['_dispatch_pending'].assert_not_called()

    def test_private_completed_runs_do_not_count_as_known(self):
        self.mocks['fetch_all'].return_value = [
            {'source_url': 'https://soundcloud.com/x/private', 'status': 'completed', 'set_title': 'P',
             'visibility': 'private', 'source_metadata': {}},
        ]
        self.mocks['DjSetDiscoverer'].return_value.discover.return_value = [_set('https://soundcloud.com/x/private')]
        job.run('submission', requester_is_admin=True)
        self.assertEqual(['https://soundcloud.com/x/private'], self.queued_urls())

    def test_ai_review_rejects_but_queues_unsure(self):
        Verdict = job.discovery_review.Verdict
        self.mocks['DjSetDiscoverer'].return_value.discover.return_value = [
            _set('https://soundcloud.com/x/a'), _set('https://soundcloud.com/x/b'), _set('https://soundcloud.com/x/c')]
        with patch.object(Config, 'DISCOVERY_AI_REVIEW', 'auto'), \
             patch.object(job.discovery_review, 'available', return_value=True), \
             patch.object(job.discovery_review, 'can_run', return_value=True), \
             patch.object(job.discovery_review, 'build_profile', return_value={'profile': 'p', 'namesakes': []}) as profile, \
             patch.object(job.discovery_review, 'review', return_value=[
                 Verdict('keep', 'set', 'ok'), Verdict('reject', 'namesake', 'folk singer'), Verdict('unsure', 'other', '?')]):
            job.run('submission', requester_is_admin=True)
        self.assertTrue(profile.call_args.kwargs['web'])  # no accepted sets yet, so the profile uses the web
        self.assertEqual(['https://soundcloud.com/x/a', 'https://soundcloud.com/x/c'], self.queued_urls())
        self.assertEqual([('https://soundcloud.com/x/b', 'rejected', 'AI review: namesake: folk singer')], self.dropped())

    def test_rerun_keeps_earlier_rejections_it_did_not_find_again(self):
        Verdict = job.discovery_review.Verdict
        self.mocks['DjSetDiscoverer'].return_value.discover.return_value = [
            _set('https://soundcloud.com/x/a'), _set('https://soundcloud.com/x/b')]
        with patch.object(Config, 'DISCOVERY_AI_REVIEW', 'auto'), \
             patch.object(job.discovery_review, 'available', return_value=True), \
             patch.object(job.discovery_review, 'can_run', return_value=True), \
             patch.object(job.discovery_review, 'build_profile', return_value={'profile': 'p', 'namesakes': []}), \
             patch.object(job.discovery_review, 'review', return_value=[
                 Verdict('keep', 'set', 'ok'), Verdict('reject', 'track', 'single')]):
            job.run('submission', requester_is_admin=True)
        deletes = [call for call in self.mocks['execute'].call_args_list
                   if 'delete from ops.discovery_candidates' in call.args[0]]
        self.assertEqual(1, len(deletes))
        sql, params = deletes[0].args
        self.assertIn("status not in ('rejected', 'skipped')", sql)
        self.assertEqual(('submission', ['https://soundcloud.com/x/a', 'https://soundcloud.com/x/b']), params)

    def test_ai_review_failure_queues_everything(self):
        self.mocks['DjSetDiscoverer'].return_value.discover.return_value = [
            _set('https://soundcloud.com/x/a'), _set('https://soundcloud.com/x/b')]
        # With DISCOVERY_REVIEW_REQUIRED=false discovery still queues without the review.
        self.stack.enter_context(patch.dict('os.environ', {'DISCOVERY_REVIEW_REQUIRED': 'false'}))
        with patch.object(Config, 'DISCOVERY_AI_REVIEW', 'auto'), \
             patch.object(job.discovery_review, 'available', return_value=True), \
             patch.object(job.discovery_review, 'can_run', return_value=True), \
             patch.object(job.discovery_review, 'build_profile', side_effect=RuntimeError('CLI not logged in')):
            job.run('submission', requester_is_admin=True)
        self.assertEqual(['https://soundcloud.com/x/a', 'https://soundcloud.com/x/b'], self.queued_urls())
        events = [call.kwargs.get('event_type') for call in self.mocks['insert_worker_event'].call_args_list]
        self.assertIn('submission.discovery.review_failed', events)

    def test_missing_cli_skips_review(self):
        self.mocks['DjSetDiscoverer'].return_value.discover.return_value = [_set('https://soundcloud.com/x/a')]
        # With DISCOVERY_REVIEW_REQUIRED=false discovery still queues without the review.
        self.stack.enter_context(patch.dict('os.environ', {'DISCOVERY_REVIEW_REQUIRED': 'false'}))
        with patch.object(Config, 'DISCOVERY_AI_REVIEW', 'auto'), \
             patch.object(job.discovery_review, 'available', return_value=False), \
             patch.object(job.discovery_review, 'review') as review:
            job.run('submission', requester_is_admin=True)
        review.assert_not_called()
        self.assertEqual(['https://soundcloud.com/x/a'], self.queued_urls())

    def skipped_reason(self):
        return [call.kwargs.get('message') for call in self.mocks['insert_worker_event'].call_args_list
                if call.kwargs.get('event_type') == 'submission.discovery.review_skipped']

    def deep_flag(self):
        return self.mocks['DjSetDiscoverer'].call_args.kwargs['deep_soundcloud']

    def test_review_and_deep_searches_run_for_an_admin(self):
        self.mocks['DjSetDiscoverer'].return_value.discover.return_value = [_set('https://soundcloud.com/x/a')]
        with patch.object(Config, 'DISCOVERY_AI_REVIEW', 'auto'), \
             patch.object(Config, 'DISCOVERY_DEEP_SOUNDCLOUD', 'auto'), \
             patch.object(job.discovery_review, 'available', return_value=True), \
             patch.object(job.discovery_review, 'can_run', return_value=True), \
             patch.object(job.discovery_review, 'build_profile', return_value={'profile': 'p', 'namesakes': []}), \
             patch.object(job.discovery_review, 'review', return_value=[job.discovery_review.Verdict('keep', 'set', 'ok')]) as review:
            job.run('submission', requester_is_admin=True)
        review.assert_called_once()
        self.assertTrue(self.deep_flag())
        self.assertEqual([], self.skipped_reason())

    def test_non_admin_gets_no_review_and_no_deep_searches(self):
        self.mocks['fetch_one'].side_effect = [
            {'id': 'submission', 'artist_name': 'Test DJ', 'artist_aliases': [], 'max_sets_override': 1},
            {'count': 1},
        ]
        self.mocks['DjSetDiscoverer'].return_value.discover.return_value = [_set('https://soundcloud.com/x/a')]
        with patch.object(Config, 'DISCOVERY_AI_REVIEW', 'auto'), \
             patch.object(Config, 'DISCOVERY_DEEP_SOUNDCLOUD', 'auto'), \
             patch.object(job.discovery_review, 'available', return_value=True), \
             patch.object(job.discovery_review, 'can_run') as can_run, \
             patch.object(job.discovery_review, 'review') as review:
            job.run('submission', requester_is_admin=False)
        can_run.assert_not_called()  # no Claude call at all for non-admins
        review.assert_not_called()
        self.assertFalse(self.deep_flag())
        self.assertEqual(['AI review skipped: requester is not an admin'], self.skipped_reason())
        self.assertEqual(['https://soundcloud.com/x/a'], self.queued_urls())

    def test_out_of_usage_runs_without_the_review(self):
        self.mocks['DjSetDiscoverer'].return_value.discover.return_value = [_set('https://soundcloud.com/x/a')]
        # With DISCOVERY_REVIEW_REQUIRED=false discovery still queues without the review.
        self.stack.enter_context(patch.dict('os.environ', {'DISCOVERY_REVIEW_REQUIRED': 'false'}))
        with patch.object(Config, 'DISCOVERY_AI_REVIEW', 'auto'), \
             patch.object(Config, 'DISCOVERY_DEEP_SOUNDCLOUD', 'auto'), \
             patch.object(job.discovery_review, 'available', return_value=True), \
             patch.object(job.discovery_review, 'can_run', return_value=False), \
             patch.object(job.discovery_review, 'review') as review:
            job.run('submission', requester_is_admin=True)
        review.assert_not_called()
        self.assertFalse(self.deep_flag())
        self.assertEqual(['AI review skipped: Claude usage unavailable'], self.skipped_reason())
        self.assertEqual(['https://soundcloud.com/x/a'], self.queued_urls())
        self.mocks['_dispatch_pending'].assert_called_once()


class WorkerRoleTests(_JobTestBase):
    def test_submission_query_never_reads_authn(self):
        # The worker's database role has no access to the authn schema.
        self.mocks['DjSetDiscoverer'].return_value.discover.return_value = []
        job.run('submission')
        query = self.mocks['fetch_one'].call_args_list[0].args[0]
        self.assertNotIn('authn', query)

    def test_cli_passes_the_admin_flag(self):
        with patch.object(job, 'run') as run, \
             patch('sys.argv', ['discover_artist', '--submission-id', 's1', '--requester-is-admin', 'true']):
            job.main()
        run.assert_called_once_with('s1', requester_is_admin=True)
        with patch.object(job, 'run') as run, patch('sys.argv', ['discover_artist', '--submission-id', 's2']):
            job.main()
        run.assert_called_once_with('s2', requester_is_admin=False)


class DispatchPendingTests(unittest.TestCase):
    def test_failed_dispatch_is_recorded_not_raised(self):
        settings = SimpleNamespace(api_base_url='https://app.test', internal_secret='secret')
        with patch.object(job, 'get_settings', return_value=settings), \
             patch.object(job, 'post_callback', side_effect=RuntimeError('403')), \
             patch.object(job, 'insert_worker_event') as event:
            job._dispatch_pending('submission')
        self.assertEqual(event.call_args.kwargs['event_type'], 'submission.dispatch_deferred')
        self.assertEqual(event.call_args.kwargs['submission_id'], 'submission')


class ReviewHoldTests(_JobTestBase):
    def setUp(self):
        super().setUp()
        self.stack.enter_context(patch.object(Config, 'DISCOVERY_AI_REVIEW', 'auto'))

    def test_admin_discovery_is_held_when_claude_is_unavailable(self):
        with patch.object(job, '_ai_review_blocker', return_value='Claude usage unavailable'):
            job.run('submission', requester_is_admin=True)
        self.mocks['DjSetDiscoverer'].assert_not_called()
        self.mocks['_dispatch_pending'].assert_not_called()
        events = [call.kwargs['event_type'] for call in self.mocks['insert_worker_event'].call_args_list]
        self.assertIn('submission.discovery.review_held', events)
        held = self.mocks['mark_submission'].call_args
        self.assertEqual(held.kwargs['status'], 'failed')
        self.assertTrue(held.kwargs['error_summary'].startswith(job.HELD_SUMMARY_PREFIX))

    def test_hold_can_be_switched_off(self):
        with patch.object(job, '_ai_review_blocker', return_value='Claude usage unavailable'), \
             patch.dict('os.environ', {'DISCOVERY_REVIEW_REQUIRED': 'false'}):
            self.mocks['DjSetDiscoverer'].return_value.discover.return_value = []
            job.run('submission', requester_is_admin=True)
        self.mocks['DjSetDiscoverer'].assert_called_once()

    def test_non_admin_discovery_is_not_held(self):
        with patch.object(job, '_ai_review_blocker', return_value='requester is not an admin'):
            self.mocks['DjSetDiscoverer'].return_value.discover.return_value = []
            job.run('submission', requester_is_admin=False)
        self.mocks['DjSetDiscoverer'].assert_called_once()

    def test_review_that_fails_part_way_holds_instead_of_queuing(self):
        candidate = SimpleNamespace(url='https://soundcloud.com/test/set', platform='soundcloud',
            title='Test set', duration_minutes=30, event=None, year=None, source_links=[])
        self.mocks['DjSetDiscoverer'].return_value.discover.return_value = [candidate]
        with patch.object(job, '_ai_review_blocker', return_value=None), \
             patch.object(job, '_ai_review', return_value=None):
            job.run('submission', requester_is_admin=True)
        statements = [call.args[0] for call in self.mocks['execute'].call_args_list]
        self.assertFalse(any('insert into ops.set_runs' in sql for sql in statements))
        self.assertEqual(self.mocks['mark_submission'].call_args.kwargs['status'], 'failed')

