import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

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

    def test_a_test_that_a_patch_brings_stops_the_check_when_it_fails(self):
        # Plain upstream doesn't have it, so before 2026-12-27 nobody heard of it (agent queue item 1158).
        plain = u.results(report("/p", [("old name", "passed"), ("ok", "passed")]), "/p")
        ours = u.results(report("/o", [("new name", "failed"), ("ok", "passed"), ("brought", "passed"), ("later", "todo"), ("not here", "skipped")]), "/o")
        r = u.compare(plain, ours, {("a.test.ts", "old name"): ("0001", "renamed")})
        self.assertEqual(r["own_fail"], [("a.test.ts", "new name")])
        self.assertEqual((r["new_fail"], r["missing"]), ([], []))
        # With a reason on the list it is known; once it passes, its line is stale.
        known = {("a.test.ts", "old name"): ("0001", "renamed"), ("a.test.ts", "new name"): ("0001", "why")}
        self.assertEqual(u.compare(plain, ours, known)["own_fail"], [])

    def test_a_test_file_of_a_patch_that_does_not_load_stops_the_check(self):
        ours = u.results({"testResults": [{"name": "/o/new.test.ts", "status": "failed", "message": "x is not exported", "assertionResults": []}]}, "/o")
        self.assertEqual(u.compare({}, ours, {})["own_fail"], [("new.test.ts", u.WHOLE_FILE)])
        # One that doesn't load on plain upstream either is upstream's own.
        self.assertEqual(u.compare(dict(ours), ours, {})["own_fail"], [])

    def test_the_overlays_tests_are_the_engine_jobs(self):
        ours = u.results(report("/o", [("x", "failed")]), "/o")
        self.assertEqual(u.compare({}, ours, {}, frozenset({"a.test.ts"}))["own_fail"], [])
        self.assertIn("apps/sticks-engine/src/engine.test.ts", u.build_engine.overlay_files(u.build_engine.OVERLAY))

    def test_what_passes_on_its_own_is_flaky_and_what_does_not_run_is_not(self):
        again = {("a", "x"): "passed", ("a", "y"): "failed"}
        self.assertTrue(u.passed_alone(("a", "x"), again))
        for k in (("a", "y"), ("a", "z"), ("b", u.WHOLE_FILE)):
            self.assertFalse(u.passed_alone(k, again))
        self.assertTrue(u.passed_alone(("a", u.WHOLE_FILE), again))
        self.assertFalse(u.passed_alone(("a", u.WHOLE_FILE), {**again, ("a", u.WHOLE_FILE): "failed"}))

    def test_the_whole_check_goes_red_and_says_which(self):
        with tempfile.TemporaryDirectory() as d:
            paths = []
            for name, tests in (("plain", [("ok", "passed")]), ("ours", [("ok", "passed"), ("brought by a patch", "failed")])):
                r = report(f"/{name}", tests)
                r["testResults"].append({"name": f"/{name}/b.test.ts", "assertionResults": []})
                paths.append(str(Path(d) / f"{name}.json"))
                Path(paths[-1]).write_text(json.dumps(r))
            with mock.patch.object(u, "read_differences", return_value={}), mock.patch.object(sys, "argv", ["x", "--compare", *paths]), contextlib.redirect_stdout(io.StringIO()) as said:
                self.assertEqual(u.main(), 1)
            self.assertIn("- Our own patch test fails: a.test.ts | brought by a patch", said.getvalue())

    def test_a_listed_test_that_passes_is_stale(self):
        ours = u.results(report("/o", [("changed", "passed")]), "/o")
        self.assertEqual(u.compare({}, ours, {("a.test.ts", "changed"): ("0001", "x")})["stale"], [("a.test.ts", "changed")])

    def test_the_list_parses(self):
        self.assertTrue(u.read_differences(u.DIFFS.read_text()))
        with self.assertRaises(ValueError):
            u.read_differences("0001 | only two")


if __name__ == "__main__":
    unittest.main()
