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


if __name__ == "__main__":
    unittest.main()
