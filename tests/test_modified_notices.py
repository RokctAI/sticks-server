import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import build_engine as b  # noqa: E402

PATCH = """--- a/apps/api/src/x.ts
+++ b/apps/api/src/x.ts
@@ -1 +1 @@
--- /dev/null
+++ b/apps/api/src/new.ts
--- a/config.json
+++ b/config.json
"""


class ModifiedNotices(unittest.TestCase):
    def test_lists_only_files_a_patch_modifies(self):
        self.assertEqual(b.patched_files(PATCH), ["apps/api/src/x.ts", "config.json"])

    def test_notice_goes_after_a_shebang_and_is_not_doubled(self):
        once = b.with_notice("#!/usr/bin/env node\nrun();\n", ["0001"])
        self.assertEqual(once.splitlines()[1], "// Modified for Sticks by ROKCT INTELLIGENCE (PTY) LTD; see sticks-server patches 0001.")
        plain = b.with_notice(b.with_notice("a;\n", ["0001"]), ["0001", "0002"])
        self.assertEqual(plain.count("Modified for Sticks"), 1)
        self.assertTrue(plain.endswith("a;\n"))

    def test_stamps_files_and_writes_the_list(self):
        with tempfile.TemporaryDirectory() as d:
            co, pd = Path(d) / "co", Path(d) / "p"
            (co / "apps/api/src").mkdir(parents=True)
            pd.mkdir()
            (co / "apps/api/src/x.ts").write_text("x;\n")
            (co / "config.json").write_text("{}\n")
            (pd / "0001-a.patch").write_text(PATCH)
            self.assertEqual(b.stamp_modified(co, pd, ["0001-a.patch"]), ["apps/api/src/x.ts", "config.json"])
            self.assertTrue((co / "apps/api/src/x.ts").read_text().startswith("// Modified for Sticks"))
            self.assertEqual((co / "config.json").read_text(), "{}\n")
            self.assertIn("config.json  (0001)", (co / "STICKS-CHANGES.txt").read_text())


if __name__ == "__main__":
    unittest.main()
