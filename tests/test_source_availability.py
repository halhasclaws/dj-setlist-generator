import unittest

from worker.source_availability import classify_unavailable_source


class ClassifyUnavailableSourceTest(unittest.TestCase):
    def reason(self, message):
        result = classify_unavailable_source(message)
        return result[0] if result else None

    def test_real_messages_from_december_2026_runs(self):
        # Desert Sound Colony, Chez Damier and Boogie Blind bootstraps on GitHub runners.
        self.assertEqual(self.reason("ERROR: [youtube] E30KSRSd6e8: Offline."), "livestream_offline")
        self.assertEqual(
            self.reason(
                "ERROR: [youtube] Hc2YGcVwQyI: Sorry, this content is age-restricted. To view this video, "
                "please provide more info so we can be sure you're an adult. Learn more"
            ),
            "age_restricted",
        )
        self.assertEqual(
            self.reason("ERROR: [youtube] koFOHqR2kro: Video unavailable. It was blocked due to the claimed content by SME."),
            "copyright_blocked",
        )

    def test_other_permanent_causes(self):
        self.assertEqual(self.reason("ERROR: [youtube] abc: Private video. Sign in if you've been granted access"), "private")
        self.assertEqual(self.reason("ERROR: [youtube] abc: Video unavailable. This video has been removed by the uploader"), "removed")
        self.assertEqual(self.reason("ERROR: [youtube] abc: This live event will begin in 3 days."), "livestream_offline")
        self.assertEqual(
            self.reason("ERROR: [youtube] abc: Video unavailable. The uploader has not made this video available in your country"),
            "geo_blocked",
        )

    def test_retryable_failures_stay_ordinary(self):
        for message in (
            "ERROR: [youtube] abc: Sign in to confirm you're not a bot. Use --cookies-from-browser",
            "ERROR: [youtube] abc: Sign in to confirm your age. This video may be inappropriate. Sign in to confirm you're not a bot",
            "ERROR: unable to download video data: HTTP Error 403: Forbidden",
            "ERROR: [youtube] abc: Video unavailable",
            "ERROR: [soundcloud] 123: Read timed out",
            "Offline mode enabled for cache",
            "",
        ):
            self.assertIsNone(classify_unavailable_source(message), message)


if __name__ == "__main__":
    unittest.main()
