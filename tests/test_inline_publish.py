"""In-job publishing: a recognition lane publishes only with a won claim."""
import os
import unittest
from unittest.mock import patch

import worker.jobs.process_set as process_set


class InlinePublishClaimTests(unittest.TestCase):
    def test_no_workflow_run_id_never_claims(self):
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("GITHUB_RUN_ID", None)
            with patch.object(process_set, "claim_inline_publish") as claim:
                self.assertFalse(process_set.claim_publish_phase("run", slot_index=0))
                claim.assert_not_called()

    def test_claim_error_leaves_publishing_to_the_publish_job(self):
        with patch.dict(os.environ, {"GITHUB_RUN_ID": "9001"}):
            with patch.object(process_set, "claim_inline_publish", side_effect=RuntimeError("db")):
                self.assertFalse(process_set.claim_publish_phase("run", slot_index=0))

    def test_won_claim_is_reported_and_passes_owner(self):
        with patch.dict(os.environ, {"GITHUB_RUN_ID": "9001"}):
            with patch.object(process_set, "claim_inline_publish", return_value=True) as claim, \
                 patch.object(process_set, "_load_run", return_value={"submission_id": "s"}), \
                 patch.object(process_set, "insert_worker_event") as event:
                self.assertTrue(process_set.claim_publish_phase("run", slot_index=4))
                claim.assert_called_once_with("run", workflow_run_id="9001", slot_index=4)
                self.assertEqual(event.call_args.kwargs["event_type"], "set_run.publish.inline_claimed")

    def test_lost_claim_does_nothing(self):
        with patch.dict(os.environ, {"GITHUB_RUN_ID": "9001"}):
            with patch.object(process_set, "claim_inline_publish", return_value=False), \
                 patch.object(process_set, "insert_worker_event") as event:
                self.assertFalse(process_set.claim_publish_phase("run", slot_index=1))
                event.assert_not_called()


class LateLaneTests(unittest.TestCase):
    published = {"status": "completed", "published_set_id": "set-1",
                 "source_metadata": {"inline_publish_claim": {"workflow_run_id": "9001"}}}

    def run_phase(self, run_row, error=None):
        import asyncio

        async def recognize(*_args, **_kwargs):
            if error:
                raise error
            return {"lease_count": 1, "recognized_count": 1}

        with patch.dict(os.environ, {"GITHUB_RUN_ID": "9001"}), \
             patch.object(process_set, "_load_run", return_value=run_row), \
             patch.object(process_set, "_recognize_phase", side_effect=recognize) as inner:
            result = asyncio.run(process_set.recognize_phase("run", slot_index=8))
        return result, inner

    def test_lane_that_starts_after_publication_exits_cleanly(self):
        result, inner = self.run_phase(self.published)
        self.assertEqual(result, {"lease_count": 0, "recognized_count": 0})
        inner.assert_not_called()

    def test_fence_after_publication_by_another_lane_is_not_a_failure(self):
        rows = iter([{"status": "recognizing", "source_metadata": {}}, self.published])
        import asyncio

        async def recognize(*_args, **_kwargs):
            raise RuntimeError("shared_owner_or_scope_changed")

        with patch.dict(os.environ, {"GITHUB_RUN_ID": "9001"}), \
             patch.object(process_set, "_load_run", side_effect=lambda _id: next(rows)), \
             patch.object(process_set, "_recognize_phase", side_effect=recognize):
            result = asyncio.run(process_set.recognize_phase("run", slot_index=8))
        self.assertEqual(result, {"lease_count": 0, "recognized_count": 0})

    def test_errors_on_an_unpublished_run_still_fail(self):
        with self.assertRaises(RuntimeError):
            self.run_phase({"status": "recognizing", "source_metadata": {}}, error=RuntimeError("boom"))

    def test_publication_by_another_workflow_still_fails(self):
        other = dict(self.published, source_metadata={"inline_publish_claim": {"workflow_run_id": "7"}})
        with self.assertRaises(RuntimeError):
            self.run_phase(other, error=RuntimeError("fence"))


if __name__ == "__main__":
    unittest.main()
