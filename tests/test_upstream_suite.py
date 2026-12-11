import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import upstream_suite as u  # noqa: E402


def report(root, tests):
    return {"testResults": [{"name": f"{root}/a.test.ts", "assertionResults": [{"fullName": n, "status": s} for n, s in tests]}]}


class Compare(unittest.TestCase):
    def test_judges_only_tests_that_pass_upstream(self):
        plain = u.results(report("/p", [("ok", "passed"), ("env", "failed"), ("changed", "passed"), ("gone", "passed")]), "/p")
        ours = u.results(report("/o", [("ok", "failed"), ("env", "failed"), ("changed", "failed")]), "/o")
        r = u.compare(plain, ours, {("a.test.ts", "changed"): ("0001", "on purpose")})
        self.assertEqual(r["new_fail"], [("a.test.ts", "ok")])
        self.assertEqual(r["missing"], [("a.test.ts", "gone")])
        self.assertEqual(r["expected"], [("a.test.ts", "changed")])

    def test_a_listed_test_that_passes_is_stale(self):
        ours = u.results(report("/o", [("changed", "passed")]), "/o")
        self.assertEqual(u.compare({}, ours, {("a.test.ts", "changed"): ("0001", "x")})["stale"], [("a.test.ts", "changed")])

    def test_the_list_parses(self):
        self.assertTrue(u.read_differences(u.DIFFS.read_text()))
        with self.assertRaises(ValueError):
            u.read_differences("0001 | only two")


if __name__ == "__main__":
    unittest.main()
