import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import upstream_watch as w  # noqa: E402

LS = "a\trefs/tags/v0.16.0\nb\trefs/tags/v0.21.0\nc\trefs/tags/v0.9.0\nd\trefs/tags/android\ne\trefs/tags/v0.26.0\n"


class Watch(unittest.TestCase):
    def test_lists_only_newer_releases_oldest_first(self):
        self.assertEqual(w.newer_tags(LS, "v0.16.0"), ["v0.21.0", "v0.26.0"])
        self.assertEqual(w.newer_tags(LS, "v0.26.0"), [])

    def test_a_merged_copied_pr_asks_to_drop_our_copy(self):
        fetch = lambda path: {"merged_at": "2026-12-05T10:00:00Z", "merge_commit_sha": ""}
        lines, act = w.copied_pr_lines([("0013-x.patch", "o/r", 6917)], None, [], fetch=fetch)
        self.assertTrue(act)
        self.assertIn("MERGED upstream on 2026-12-05", lines[0])

    def test_an_open_copied_pr_keeps_our_copy(self):
        lines, act = w.copied_pr_lines([("0012-x.patch", "o/r", 6915)], None, [], fetch=lambda p: {"state": "open"})
        self.assertFalse(act)
        self.assertIn("keep our copy", lines[0])


if __name__ == "__main__":
    unittest.main()
