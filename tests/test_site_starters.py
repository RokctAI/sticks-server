import json
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import build_site_starters as starters  # noqa: E402
import try_site_starter as trial  # noqa: E402


class SiteStartersTest(unittest.TestCase):
    """The starter site that a Stick puts in a customer's repository. Building and opening it: scripts/try_site_starter.py."""

    def setUp(self):
        self.site = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.site)
        trial.put(self.site)
        trial.settings(self.site, email={"before_at": "desk", "after_at": "example.com"})

    def check(self):
        r = subprocess.run(["node", "lib/check.js"], cwd=self.site, capture_output=True, text=True)
        return r.returncode, r.stdout + r.stderr

    def refused(self, words):
        code, said = self.check()
        self.assertEqual(code, 1, said)
        self.assertIn(words, said)

    def test_generated_file_is_current(self):
        self.assertEqual(starters.OUT.read_text(encoding="utf-8"), starters.render(), "run python scripts/build_site_starters.py")

    def test_every_dependency_has_one_fixed_version(self):
        pack = json.loads((self.site / "package.json").read_text(encoding="utf-8"))
        lock = json.loads((self.site / "package-lock.json").read_text(encoding="utf-8"))
        for name, version in pack["dependencies"].items():
            self.assertRegex(version, r"^\d+\.\d+\.\d+$", name)
            self.assertEqual(lock["packages"][f"node_modules/{name}"]["version"], version)
        odd = [p for p, v in lock["packages"].items() if v.get("resolved") and not v["resolved"].startswith("https://registry.npmjs.org/")]
        self.assertEqual(odd, [])

    def test_it_says_nothing_of_who_made_it_and_holds_no_address(self):
        for path, text in starters.starters()["news"].items():
            if path == "package-lock.json":
                continue
            self.assertIsNone(re.search(r"rokct|rakazo|claude", text, re.I), path)
            self.assertIsNone(re.search(r"[\w.]+@[\w-]+\.\w+", text), path)

    def test_a_story_goes_up_only_when_it_was_checked(self):
        trial.post(self.site, "fine")
        self.assertEqual(self.check()[0], 0)
        trial.post(self.site, "not-checked", checked=None)
        self.refused("checked is missing")

    def test_what_is_wrong_is_said_in_words(self):
        for fields, words in (
            ({"topic": "sport"}, "topic must be one of: news"),
            ({"date": "2027-02-30"}, "date must be a day"),
            ({"sponsored": "Example"}, "there is no field called sponsored"),
            ({"picture": "/a.png", "picture_alt": "A", "picture_from": "B"}, "does not stand under public"),
            ({"correction": "It was 2."}, "corrected_on"),
            ({"text": ""}, "the story has no text"),
        ):
            with self.subTest(words):
                trial.post(self.site, "wrong", **fields)
                self.refused(words)

    def test_a_site_with_stories_says_how_to_reach_it(self):
        trial.post(self.site, "fine")
        trial.settings(self.site, email={"before_at": "", "after_at": ""})
        self.refused("email is empty")

    def test_settings_that_nobody_could_read_or_open(self):
        for more, words in (({"color": "#ffe14d"}, "too light"), ({"address": "www.example.com"}, "https://"), ({"advert": {"text": "Buy"}}, "advert needs")):
            with self.subTest(words):
                before = (self.site / "content/site.json").read_text(encoding="utf-8")
                trial.settings(self.site, **more)
                self.refused(words)
                (self.site / "content/site.json").write_text(before, encoding="utf-8")


if __name__ == "__main__":
    unittest.main()
