import subprocess
import tempfile
import unittest
from pathlib import Path

from scripts import upstream_app_changes as m


def sh(repo, *args):
    subprocess.run(["git", "-C", repo, *args], check=True, capture_output=True)


class UpstreamAppChanges(unittest.TestCase):
    def test_groups_by_app_and_area(self):
        changes = [("M", "apps/mobile/lib/thread/a.ts"), ("A", "apps/mobile/lib/thread/b.ts"),
                   ("M", "apps/web/src/x/y.ts"), ("D", "apps/mobile/app.json")]
        groups = m.summarise(changes)
        self.assertEqual(groups["mobile"]["lib/thread"], 2)
        self.assertEqual(groups["mobile"]["(app root)"], 1)
        self.assertEqual(groups["web"]["src/x"], 1)
        text = m.report("v1.0.0", "v1.1.0", changes)
        self.assertLess(text.index("apps/mobile"), text.index("apps/web"))

    def test_real_repo_between_tags(self):
        with tempfile.TemporaryDirectory() as repo:
            sh(repo, "init", "-q")
            sh(repo, "config", "user.email", "t@example.invalid")
            sh(repo, "config", "user.name", "t")
            Path(repo, "apps/mobile/lib").mkdir(parents=True)
            Path(repo, "apps/mobile/lib/a.ts").write_text("1")
            sh(repo, "add", "-A"); sh(repo, "commit", "-qm", "one"); sh(repo, "tag", "v1.0.0")
            self.assertEqual(m.main(["--repo", repo, "--from", "v1.0.0", "--to", "v1.0.0"]), 0)
            Path(repo, "apps/mobile/lib/a.ts").write_text("2")
            Path(repo, "README.md").write_text("x")
            sh(repo, "add", "-A"); sh(repo, "commit", "-qm", "two"); sh(repo, "tag", "v1.2.0")
            self.assertEqual(m.newest_tag(repo), "v1.2.0")
            self.assertEqual(m.main(["--repo", repo, "--from", "v1.0.0"]), 10)


class RepinGate(unittest.TestCase):
    def test_pin_moves_only_after_the_app_is_marked_updated(self):
        from scripts import sync_upstream as s
        with tempfile.TemporaryDirectory() as d:
            f = Path(d, "reviewed.txt")
            f.write_text('{"version": "1.2.0", "upstream": "v0.11.0"}')
            self.assertFalse(s.app_reviewed_for("v0.13.0", f))
            f.write_text('{"upstream": "v0.13.0"}')
            self.assertTrue(s.app_reviewed_for("v0.13.0", f))
            self.assertTrue(s.app_reviewed_for("v0.12.0", f))
            self.assertFalse(s.app_reviewed_for("v0.13.0", Path(d, "missing.txt")))
            f.write_text('{"upstream": "latest"}')
            self.assertFalse(s.app_reviewed_for("v0.13.0", f), "only a release tag counts")
            f.write_text("not json")
            self.assertFalse(s.app_reviewed_for("v0.13.0", f))


if __name__ == "__main__":
    unittest.main()


class PatchOverlapTest(unittest.TestCase):
    def test_flags_changed_files_that_a_patch_touches(self):
        import tempfile
        from pathlib import Path

        import scripts.upstream_app_changes as u

        with tempfile.TemporaryDirectory() as d:
            Path(d, "0001-x.patch").write_text("--- a/apps/api/a.ts\n+++ b/apps/api/a.ts\n@@\n", encoding="utf-8")
            patched = u.patched_files(Path(d))
        self.assertEqual(patched, {"apps/api/a.ts": ["0001-x.patch"]})
        text = "\n".join(u.patch_section([("M", "apps/api/a.ts"), ("M", "apps/web/b.ts")], patched))
        self.assertIn("  - apps/api/a.ts (changed)", text)
        withc = "\n".join(u.patch_section([("M", "apps/api/a.ts")], patched, {"apps/api/a.ts": ["Add pool option (#1)"]}))
        self.assertIn("    - [feature] Add pool option (#1)", withc)
        self.assertEqual(u.fixes_first(["Add x", "fix(api): y"]), ["[fix] fix(api): y", "[feature] Add x"])
        self.assertNotIn("apps/web/b.ts", text)
        self.assertIn("No upstream change", "\n".join(u.patch_section([], patched)))


LEFT_OUT = """| Rakazo feature | Server actions | Why left out |
|---|---|---|
| Billing, plans | `billing/*` | Rokct Pay replaces it. |
| Desktop updater | `updater/*` | Own builds. |
| Mac builds | n/a | Android and Windows only. |
"""


def test_left_out_marks_listed_features_as_skipped():
    changes = [("M", "apps/web/src/billing/plan.tsx"), ("M", "apps/api/src/routes/updater.ts"), ("M", "apps/mobile/app/chat.tsx")]
    text = "\n".join(m.left_out_section(changes, LEFT_OUT))
    assert "| Billing, plans | billing | 1 |" in text
    assert "| Desktop updater | updater | 1 |" in text
    assert "Mac builds" not in text and "docs/sticks/left-out-on-purpose.md" in text


def test_left_out_matches_app_file_names_with_dashes():
    text = "| Point and Ask | `point-ask/*`, `productchangelogcard/*` | Never uses your computer. |\n"
    changes = [("M", "apps/desktop/src/main/point-ask/point-trigger.ts"), ("M", "apps/web/src/components/account/ProductChangelogCard.tsx"),
               ("M", "apps/desktop/src/main/point-helper.ts")]
    out = "\n".join(m.left_out_section(changes, text))
    assert "| Point and Ask | point-ask, productchangelogcard | 2 |" in out


def test_left_out_unreadable_says_check_by_hand():
    assert "check it by hand" in "\n".join(m.left_out_section([("M", "apps/web/x.ts")], ""))
