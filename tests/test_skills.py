"""The platform skills (skills/*/): versions, sources, the generated engine file, and the work queue item for rules
that are due for a check (scripts/skills_due.py)."""
import datetime
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from scripts import build_skills, skills_due

ROOT = Path(__file__).resolve().parent.parent
QUEUE = """# Work queue

## How it works
1. Not an item.

## Queue (top = next)
12. **Something** (Ray)
   - Do it. Status: ready

15. **Something else**
   - Status: ready

## Run log
- a line
"""


class SkillsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        shutil.copytree(ROOT / "skills", self.tmp / "skills")
        self.root = self.tmp / "skills"

    def change(self, fn):
        p = self.root / "bbbee" / "skill.json"
        meta = json.loads(p.read_text(encoding="utf-8"))
        fn(meta)
        p.write_text(json.dumps(meta), encoding="utf-8")

    def refuses(self, text):
        with self.assertRaisesRegex(ValueError, text):
            build_skills.read_all(self.root)

    def test_generated_file_is_current(self):
        self.assertEqual(build_skills.OUT.read_text(encoding="utf-8"), build_skills.render(), "run python scripts/build_skills.py")

    def test_every_skill_reads_and_has_evals(self):
        skills = build_skills.read_all()
        self.assertIn("B-BBEE", [s["name"] for s in skills])
        for s in skills:
            self.assertTrue((ROOT / "skills" / s["key"] / "evals.json").exists(), s["key"])
            # The line in every Stick's list costs credits on every turn, and the skill itself when it is read.
            self.assertLess(len(s["description"]), 160)
            for v in s["versions"]:
                self.assertLess(len(v["body"]), 8000)

    def test_a_version_needs_its_day_its_source_and_what_changed(self):
        self.change(lambda m: m["versions"][0].update(sources=[]))
        self.refuses("name the pages")
        self.change(lambda m: m["versions"][0].update(sources=["https://a.example"], rules_checked="last week"))
        self.refuses("rules_checked is a day")
        self.change(lambda m: m["versions"][0].update(rules_checked="2026-12-25", changed=" "))
        self.refuses("say what changed")

    def test_current_and_files_must_exist(self):
        self.change(lambda m: m.update(current="9.9.9"))
        self.refuses("not one of its versions")
        self.change(lambda m: m.update(current="1.0.0"))
        (self.root / "bbbee" / "1.1.0.md").write_text("new", encoding="utf-8")
        self.refuses("differ")

    def test_owners_never_see_a_version(self):
        p = self.root / "bbbee" / "1.0.0.md"
        p.write_text(p.read_text(encoding="utf-8") + "\nThis is 1.0.0.", encoding="utf-8")
        self.refuses("owners never see versions")

    def test_a_released_version_is_not_edited(self):
        """A version that is on main stays as it is: a change is a new version. rules_checked may move."""
        def git(*args):
            return subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True)
        base = next((r for r in ("origin/main", "main") if git("rev-parse", "--verify", "--quiet", r).returncode == 0), None)
        if base is None:
            self.skipTest("main is not in this checkout")
        for name in git("ls-tree", "-r", "--name-only", base, "skills/").stdout.split():
            if name.endswith((".md", ".rules.json")) and name != "skills/README.md":
                self.assertTrue((ROOT / name).exists(), f"{name} was released: keep it, it is the way back")
                self.assertEqual((ROOT / name).read_text(encoding="utf-8"), git("show", f"{base}:{name}").stdout,
                                 f"{name} was released: make a new version")

    def test_due_after_its_days_and_not_before(self):
        for other in [p for p in self.root.iterdir() if p.is_dir() and p.name != "bbbee"]:
            shutil.rmtree(other)
        self.assertEqual(skills_due.due(datetime.date(2027, 3, 24), self.root), [])
        got = skills_due.due(datetime.date(2027, 3, 25), self.root)
        self.assertEqual([(s["key"], s["checked"]) for s in got], [("bbbee", "2026-12-25")])

    def test_labour_law_is_checked_after_the_march_wage_and_every_two_months(self):
        """The minimum wage changes every 1 March, so its rules may never go unread through one."""
        for start, due in [(datetime.date(2027, 2, 22), False), (datetime.date(2027, 2, 23), True)]:
            self.assertEqual("labour-law" in [s["key"] for s in skills_due.due(start, self.root)], due)
        got = next(s for s in skills_due.due(datetime.date(2027, 3, 1), self.root) if s["key"] == "labour-law")
        self.assertIn("1 March", " ".join(got["watch"]))

    def test_one_queue_item_until_it_is_checked_again(self):
        for other in [p for p in self.root.iterdir() if p.is_dir() and p.name != "bbbee"]:
            shutil.rmtree(other)
        today = datetime.date(2027, 4, 5)
        once = skills_due.add_items(QUEUE, skills_due.due(today, self.root), today)
        self.assertIn("\n16. **Read the rules of the B-BBEE skill again**", once)
        self.assertLess(once.index("16. **"), once.index("## Run log"))
        self.assertIn("Look out for", once)
        self.assertEqual(once.replace(once[once.index("16. **"):once.index("## Run log")], ""), QUEUE)
        self.assertEqual(skills_due.add_items(once, skills_due.due(today, self.root), today), once)
        # Checked, and due again a quarter later: that is a new item.
        self.change(lambda m: m["versions"][0].update(rules_checked="2027-04-06"))
        later = datetime.date(2027, 8, 2)
        self.assertIn("17. **Read the rules", skills_due.add_items(once, skills_due.due(later, self.root), later))

    def test_a_queue_that_looks_different_stops_it(self):
        with self.assertRaises(ValueError):
            skills_due.add_items("# Something else\n", skills_due.due(datetime.date(2028, 1, 1), self.root), datetime.date(2028, 1, 1))


if __name__ == "__main__":
    unittest.main()
