import unittest
from unittest.mock import patch

import discovery_review as dr


class BuildProfileTests(unittest.TestCase):
    def test_profile_text_carries_signals_and_namesakes(self):
        fake = {"profile": "House DJ from Brooklyn.", "aliases": ["Alt"], "home_signals": ["The Lot Radio"],
                "namesakes": ["A singer"]}
        cands = [dr.Candidate("Set at The Lot", "The Lot Radio", 60, 2025, "https://example.com/1")]
        with patch.object(dr, "_run_claude", return_value=dict(fake)) as run:
            out = dr.build_profile("Test DJ", ["Test"], cands, web=False)
        prompt = run.call_args[0][0]
        self.assertNotIn("web search", prompt)
        self.assertIn("Performs as: Test DJ, Test, Alt", out["profile"])
        self.assertIn("The Lot Radio", out["profile"])
        self.assertIn("not this artist): A singer", out["profile"])
        self.assertEqual(out["namesakes"], ["A singer"])

    def test_group_members_go_to_related_acts_not_aliases(self):
        fake = {"profile": "Montreal duo.", "aliases": [], "home_signals": [], "namesakes": [],
                "related_acts": ["Priori (member)", "Patrick Holland (member, ex Project Pablo)"]}
        with patch.object(dr, "_run_claude", return_value=dict(fake)) as run:
            out = dr.build_profile("Jump Source", [], [], web=False)
        prompt = run.call_args[0][0]
        self.assertIn("do not list the members' own names or solo projects", prompt)
        self.assertIn("Performs as: Jump Source\n", out["profile"])
        self.assertIn("Related acts whose sets are not this artist's sets", out["profile"])
        self.assertIn("Priori (member)", out["profile"])

    def test_alias_that_names_a_related_act_is_dropped(self):
        fake = {"profile": "Montreal DJ.", "aliases": ["Francis Oak", "Jump Source (with Patrick Holland)"],
                "home_signals": [], "namesakes": [], "related_acts": ["Jump Source", "Ntel"]}
        with patch.object(dr, "_run_claude", return_value=dict(fake)):
            out = dr.build_profile("Priori", [], [], web=False)
        self.assertIn("Performs as: Priori, Francis Oak\n", out["profile"])
        self.assertEqual(["Francis Oak"], out["aliases"])

    def test_judge_sees_description_and_fan_mix_rule(self):
        seen = []

        def fake(prompt, schema, model, tools=()):
            seen.append(prompt)
            return {"verdicts": [{"i": 0, "verdict": "reject", "kind": "tracklist", "reason": "fan mix"}]}

        cand = dr.Candidate("Project Pablo", "&i", 54, 2025, "https://soundcloud.com/x/y",
                            description="Tribute to Patrick Holland's recent album INFRA.")
        with patch.object(dr, "_run_claude", side_effect=fake):
            dr.review("Project Pablo", "p", [cand])
        self.assertIn("Tribute to Patrick Holland", seen[0])
        self.assertIn("fan mix", seen[0])
        self.assertIn("presents", seen[0])

    def test_judge_prompt_rejects_related_acts(self):
        seen = []

        def fake(prompt, schema, model, tools=()):
            seen.append(prompt)
            return {"verdicts": [{"i": 0, "verdict": "reject", "kind": "related", "reason": "member solo"}]}

        with patch.object(dr, "_run_claude", side_effect=fake):
            out = dr.review("Jump Source", "p", [dr.Candidate("Priori @ NTS", "NTS", 60, 2025, "https://e.com/1")])
        self.assertIn("related act", seen[0])
        self.assertEqual("related", out[0].kind)

    def test_web_search_only_without_accepted_sets(self):
        fake = {"profile": "p", "aliases": [], "home_signals": [], "namesakes": []}
        with patch.object(dr, "_run_claude", return_value=dict(fake)) as run:
            dr.build_profile("Test DJ", [], [], web=True)
        self.assertEqual(run.call_args[0][3], ("WebSearch",))
        self.assertIn("trust the recordings", run.call_args[0][0])


class ReviewEscalationTests(unittest.TestCase):
    def _cands(self, n):
        return [dr.Candidate(f"Set {i}", "ch", 60, 2025, "https://example.com/x") for i in range(n)]

    def test_only_unsure_go_to_the_second_model(self):
        calls = []

        def fake(prompt, schema, model, tools=()):
            calls.append((model, None))
            if model == dr.REVIEW_MODEL:
                return {"verdicts": [
                    {"i": 0, "verdict": "keep", "kind": "set", "reason": "a"},
                    {"i": 1, "verdict": "unsure", "kind": "other", "reason": "b"},
                    {"i": 2, "verdict": "reject", "kind": "talk", "reason": "c"},
                ]}
            self.assertIn("Set 1", prompt)
            self.assertNotIn("Set 0", prompt)
            return {"verdicts": [{"i": 0, "verdict": "reject", "kind": "namesake", "reason": "other DJ"}]}

        with patch.object(dr, "_run_claude", side_effect=fake), patch.object(dr, "ESCALATE_MODEL", "opus"):
            out = dr.review("Test DJ", "p", self._cands(3))
        self.assertEqual([v.verdict for v in out], ["keep", "reject", "reject"])
        self.assertEqual(out[1].kind, "namesake")
        self.assertTrue(out[1].reason.startswith("opus:"))
        self.assertEqual([m for m, _ in calls], [dr.REVIEW_MODEL, "opus"])

    def test_second_model_off_or_failing_leaves_unsure(self):
        first = {"verdicts": [{"i": 0, "verdict": "unsure", "kind": "other", "reason": "?"}]}
        with patch.object(dr, "_run_claude", return_value=first) as run, patch.object(dr, "ESCALATE_MODEL", "off"):
            out = dr.review("Test DJ", "p", self._cands(1))
        self.assertEqual(out[0].verdict, "unsure")
        self.assertEqual(run.call_count, 1)

        def fake(prompt, schema, model, tools=()):
            if model == "opus":
                raise RuntimeError("boom")
            return first
        with patch.object(dr, "_run_claude", side_effect=fake), patch.object(dr, "ESCALATE_MODEL", "opus"):
            out = dr.review("Test DJ", "p", self._cands(1))
        self.assertEqual(out[0].verdict, "unsure")

    def test_skipped_candidates_are_escalated(self):
        def fake(prompt, schema, model, tools=()):
            if model == dr.REVIEW_MODEL:
                return {"verdicts": [{"i": 0, "verdict": "keep", "kind": "set", "reason": "a"}]}
            return {"verdicts": [{"i": 0, "verdict": "keep", "kind": "set", "reason": "b"}]}
        with patch.object(dr, "_run_claude", side_effect=fake), patch.object(dr, "ESCALATE_MODEL", "opus"):
            out = dr.review("Test DJ", "p", self._cands(2))
        self.assertEqual([v.verdict for v in out], ["keep", "keep"])
        self.assertTrue(out[1].reason.startswith("opus:"))


if __name__ == "__main__":
    unittest.main()


class CanRunTests(unittest.TestCase):
    def test_false_when_cli_missing(self):
        with patch.object(dr, "available", return_value=False), \
             patch.object(dr, "_run_claude") as run:
            self.assertFalse(dr.can_run())
        run.assert_not_called()

    def test_false_when_a_probe_call_fails(self):
        with patch.object(dr, "available", return_value=True), \
             patch.object(dr, "_run_claude", side_effect=RuntimeError("usage limit reached")):
            self.assertFalse(dr.can_run())

    def test_true_when_probes_pass(self):
        with patch.object(dr, "available", return_value=True), \
             patch.object(dr, "_run_claude", return_value={"ok": True}) as run:
            self.assertTrue(dr.can_run())
        models = [call.args[2] for call in run.call_args_list]
        self.assertEqual(list(dict.fromkeys([dr.PROFILE_MODEL, dr.REVIEW_MODEL])), models)
