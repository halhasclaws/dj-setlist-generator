"""D06 URL_OK accepts exactly the SoundCloud URL forms the normalizer produces."""
import re
import unittest

from source_url_normalizer import clean_soundcloud_url
from worker.jobs.catalogue_rerun import URL_OK

PATTERNS = [p.replace('\\\\', '\\') for p in re.findall(r"~ '([^']+)'", URL_OK)]


def ok(url: str) -> bool:
    return 'soundcloud' not in url.lower() or any(re.search(p, url) for p in PATTERNS)


class UrlOkTest(unittest.TestCase):
    def test_canonical_forms_pass(self):
        for raw in ('https://soundcloud.com/a/b',
                    'https://soundcloud.com/a/b?si=x&utm_source=y',
                    'https://soundcloud.com/a/b?in=c/sets/d',
                    'https://www.soundcloud.com/a/b?in=c/sets/d&si=z'):
            canon = clean_soundcloud_url(raw)
            self.assertTrue(ok(canon), canon)

    def test_non_canonical_forms_skip(self):
        for url in ('https://soundcloud.com/a/b?in=c/sets/d',     # unencoded: canonical differs
                    'https://soundcloud.com/a/b?si=x',
                    'https://soundcloud.com/a/b?in=c%2Fsets%2Fd&si=x',
                    'https://m.soundcloud.com/a/b'):
            self.assertFalse(ok(url), url)
            self.assertNotEqual(clean_soundcloud_url(url), url)

    def test_youtube_unaffected(self):
        self.assertTrue(ok('https://www.youtube.com/watch?v=abc'))


if __name__ == '__main__':
    unittest.main()
