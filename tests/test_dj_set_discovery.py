import unittest
from unittest.mock import patch
from config import Config

from dj_set_discovery import (
    DiscoveredSet,
    _build_search_queries,
    _deduplicate_near_duplicates,
    _ensure_source_links,
    _filter_and_map,
    _should_reuse_cached_results,
)


class DjSetDiscoveryDedupTests(unittest.TestCase):
    def test_filter_and_map_prefers_youtube_on_exact_title_collision(self):
        raw_results = [
            {
                "title": "DJ Test Boiler Room NYC 2024",
                "channel": "DJ Test",
                "duration": 3600,
                "webpage_url": "https://soundcloud.com/dj-test/boiler-room-nyc-2024",
                "upload_date": "20240102",
            },
            {
                "title": "DJ Test Boiler Room NYC 2024",
                "channel": "DJ Test",
                "duration": 3600,
                "webpage_url": "https://www.youtube.com/watch?v=yt123",
                "upload_date": "20240103",
            },
        ]

        discovered_sets = _filter_and_map(raw_results, ["DJ Test"])

        self.assertEqual(1, len(discovered_sets))
        self.assertEqual("youtube", discovered_sets[0].platform)
        self.assertEqual("https://www.youtube.com/watch?v=yt123", discovered_sets[0].url)
        self.assertEqual(2, len(discovered_sets[0].source_links))
        self.assertEqual(
            {"soundcloud", "youtube"},
            {link["platform"] for link in discovered_sets[0].source_links},
        )

    def test_near_duplicate_dedup_prefers_youtube_over_soundcloud(self):
        discovered_sets = [
            DiscoveredSet(
                url="https://soundcloud.com/dj-test/boiler-room-nyc-2024",
                title="DJ Test Boiler Room NYC 2024",
                platform="soundcloud",
                event="Boiler Room",
                year="2024",
                duration_minutes=60,
            ),
            DiscoveredSet(
                url="https://www.youtube.com/watch?v=yt123",
                title="DJ Test live at Boiler Room NYC 2024",
                platform="youtube",
                event="Boiler Room",
                year="2024",
                duration_minutes=61,
            ),
        ]

        deduped_sets = _deduplicate_near_duplicates(discovered_sets, ["DJ Test"])

        self.assertEqual(1, len(deduped_sets))
        self.assertEqual("youtube", deduped_sets[0].platform)
        self.assertEqual("https://www.youtube.com/watch?v=yt123", deduped_sets[0].url)
        self.assertEqual(2, len(deduped_sets[0].source_links))

    def test_filter_and_map_accepts_alias_matches(self):
        raw_results = [
            {
                "title": "Danilo Plessow at Dekmantel 2024",
                "channel": "Dekmantel",
                "duration": 3600,
                "webpage_url": "https://www.youtube.com/watch?v=alias123",
                "upload_date": "20240801",
            },
        ]

        discovered_sets = _filter_and_map(raw_results, ["Motor City Drum Ensemble", "Danilo Plessow"])

        self.assertEqual(1, len(discovered_sets))
        self.assertEqual("https://www.youtube.com/watch?v=alias123", discovered_sets[0].url)

    def test_filter_and_map_matches_styled_unicode_names_and_keeps_description(self):
        raw_results = [
            {
                "title": "naffcast017 \u2299 K\u035a\u0323i\u035a\u0323a\u035a\u0323 b2b P\u035a\u0323r\u035a\u0323i\u035a\u0323o\u035a\u0323r\u035a\u0323i\u035a\u0323 @ un:send",
                "uploader": "NAFF",
                "duration": 6700,
                "webpage_url": "https://soundcloud.com/naffrecordings/naffcast017",
                "description": "Kia and Priori,   closing set",
            },
        ]

        discovered_sets = _filter_and_map(raw_results, ["Priori"])

        self.assertEqual(1, len(discovered_sets))
        self.assertEqual("Kia and Priori, closing set", discovered_sets[0].description)

    def test_same_length_alone_does_not_merge_unrelated_uploads(self):
        from dj_set_discovery import DiscoveredSet, _are_near_duplicates

        talk = DiscoveredSet("https://www.youtube.com/watch?v=a", "Medium, family constellations: fact or fiction?",
                             "youtube", "A Priori", None, 85)
        mix = DiscoveredSet("https://soundcloud.com/p/79", "Phonica Mix Series 79: Priori",
                            "soundcloud", "Phonica Records", None, 85)
        self.assertFalse(_are_near_duplicates(talk, mix, ["Priori"]))

    def test_shared_series_name_or_other_day_is_not_a_duplicate(self):
        from dj_set_discovery import DiscoveredSet, _are_near_duplicates

        names = ["Project Pablo", "Patrick Holland"]
        a = DiscoveredSet("y1", "Project Pablo Boiler Room x Sugar Mountain 2018 DJ Set", "youtube", "BR", None, 59)
        b = DiscoveredSet("y2", "Project Pablo | Boiler Room x Piknic Electronik Montreal", "youtube", "BR", None, 60)
        self.assertFalse(_are_near_duplicates(a, b, names))
        c = DiscoveredSet("s1", "Patrick Holland - 04 April", "soundcloud", "Rinse FM", None, 60)
        e = DiscoveredSet("s2", "Patrick Holland - 17 April 2022", "soundcloud", "Rinse FM", None, 60)
        self.assertFalse(_are_near_duplicates(c, e, names))
        f = DiscoveredSet("y3", "Ciel B2B Priori @TheLotRadio 12-30-2022", "youtube", "The Lot Radio", None, 122)
        g = DiscoveredSet("s3", "Ciel b2b Priori @ The Lot Radio 12 - 30 - 2022", "soundcloud", "The Lot Radio", None, 122)
        self.assertTrue(_are_near_duplicates(f, g, ["Priori"]))

    def test_build_search_queries_includes_aliases(self):
        queries = _build_search_queries(["Motor City Drum Ensemble", "Danilo Plessow"])

        self.assertTrue(any('"Motor City Drum Ensemble"' in query for query in queries))
        self.assertTrue(any('"Danilo Plessow"' in query for query in queries))

    def test_build_search_queries_adds_newest_first_youtube_search(self):
        queries = _build_search_queries(["Ben UFO", "Ben UFO"])

        self.assertEqual(1, sum(q.startswith("ytsearchdate") for q in queries))
        self.assertTrue(any(q.startswith("ytsearchdate") and q.endswith(':"Ben UFO"') for q in queries))

    def test_build_search_queries_adds_deep_soundcloud_searches(self):
        with patch.object(Config, "DISCOVERY_DEEP_SOUNDCLOUD", "true"):
            queries = _build_search_queries(["Fort Romeau"])

        self.assertIn('scsearch200:"Fort Romeau"', queries)
        self.assertIn('scsearch100:"Fort Romeau" live', queries)
        self.assertFalse(any(q.startswith("ytsearch") and "100" in q.split(":")[0] for q in queries))

    def test_deep_soundcloud_waits_for_the_ai_review(self):
        with patch.object(Config, "DISCOVERY_DEEP_SOUNDCLOUD", "auto"), \
             patch("discovery_review.available", return_value=False):
            queries = _build_search_queries(["Fort Romeau"])
        self.assertFalse(any(q.startswith("scsearch200") for q in queries))

    def test_deep_soundcloud_flag_overrides_config(self):
        with patch.object(Config, "DISCOVERY_DEEP_SOUNDCLOUD", "auto"), \
             patch("discovery_review.available", return_value=True):
            off = _build_search_queries(["Fort Romeau"], deep_soundcloud=False)
            on = _build_search_queries(["Fort Romeau"], deep_soundcloud=True)
        self.assertFalse(any(q.startswith("scsearch200") for q in off))
        self.assertIn('scsearch200:"Fort Romeau"', on)

    def test_near_duplicate_dedup_strips_alias_tokens(self):
        discovered_sets = [
            DiscoveredSet(
                url="https://soundcloud.com/mcde/live-from-lost-village",
                title="Live from Lost Village - Danilo Plessow [MCDE]",
                platform="soundcloud",
                event="Lost Village",
                year="2024",
                duration_minutes=60,
            ),
            DiscoveredSet(
                url="https://www.youtube.com/watch?v=mcde123",
                title="Motor City Drum Ensemble live from Lost Village",
                platform="youtube",
                event="Lost Village",
                year="2024",
                duration_minutes=61,
            ),
        ]

        deduped_sets = _deduplicate_near_duplicates(
            discovered_sets,
            ["Motor City Drum Ensemble", "Danilo Plessow", "MCDE"],
        )

        self.assertEqual(1, len(deduped_sets))
        self.assertEqual("youtube", deduped_sets[0].platform)

    def test_near_duplicate_dedup_accepts_exact_duration_low_similarity_match(self):
        discovered_sets = [
            DiscoveredSet(
                url="https://www.youtube.com/watch?v=ra500",
                title="RA.500 Ben UFO",
                platform="youtube",
                event="Resident Advisor",
                year="2015",
                duration_minutes=120,
            ),
            DiscoveredSet(
                url="https://soundcloud.com/resident-advisor/ra500-ben-ufo",
                title="Ben UFO - Resident Advisor 500 (28 December 2015)",
                platform="soundcloud",
                event="Resident Advisor",
                year="2015",
                duration_minutes=120,
            ),
        ]

        deduped_sets = _deduplicate_near_duplicates(discovered_sets, ["Ben UFO"])

        self.assertEqual(1, len(deduped_sets))
        self.assertEqual("youtube", deduped_sets[0].platform)
        self.assertEqual(2, len(deduped_sets[0].source_links))
        alternate = next(link for link in deduped_sets[0].source_links if not link["is_primary"])
        self.assertEqual("near_exact_duration_context_match", alternate["metadata"]["discovery_match"]["reason"])

    def test_near_duplicate_dedup_keeps_manual_review_grade_false_positive_separate(self):
        discovered_sets = [
            DiscoveredSet(
                url="https://www.youtube.com/watch?v=epic028",
                title="Raresh Rush - Epic 028 (Home Mix)",
                platform="youtube",
                event="Resident Advisor",
                year=None,
                duration_minutes=None,
            ),
            DiscoveredSet(
                url="https://soundcloud.com/example/raresh-rush-epic-021",
                title="Raresh Rush - EPIC 021 (Studio Mix)",
                platform="soundcloud",
                event="Example",
                year=None,
                duration_minutes=61,
            ),
        ]

        deduped_sets = _deduplicate_near_duplicates(discovered_sets, ["Raresh"])
        _ensure_source_links(deduped_sets)

        self.assertEqual(2, len(deduped_sets))
        self.assertTrue(all(len(item.source_links) == 1 for item in deduped_sets))

    def test_near_duplicate_dedup_rejects_same_series_different_explicit_date(self):
        discovered_sets = [
            DiscoveredSet(
                url="https://www.youtube.com/watch?v=chez1",
                title="Chez Damier @TheLotRadio 08-01-2025",
                platform="youtube",
                event="The Lot Radio",
                year="2025",
                duration_minutes=120,
            ),
            DiscoveredSet(
                url="https://soundcloud.com/thelotradio/chez-damier-the-lot-radio-08",
                title="Chez Damier @ The Lot Radio 08-24-2025",
                platform="soundcloud",
                event="The Lot Radio",
                year="2025",
                duration_minutes=122,
            ),
        ]

        deduped_sets = _deduplicate_near_duplicates(discovered_sets, ["Chez Damier"])

        self.assertEqual(2, len(deduped_sets))

    def test_cache_reuse_rejects_alias_mismatches(self):
        self.assertTrue(
            _should_reuse_cached_results(
                ["Motor City Drum Ensemble", "Danilo Plessow"],
                ["Motor City Drum Ensemble", "Danilo Plessow"],
            )
        )
        self.assertFalse(
            _should_reuse_cached_results(
                ["Motor City Drum Ensemble"],
                ["Motor City Drum Ensemble", "Danilo Plessow"],
            )
        )
        self.assertFalse(_should_reuse_cached_results(None, ["Motor City Drum Ensemble"]))


if __name__ == "__main__":
    unittest.main()
