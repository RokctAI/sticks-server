import importlib.util
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("bct", ROOT / "scripts/build_company_templates.py")
bct = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bct)


class CompanyTemplatesTest(unittest.TestCase):
    def test_generated_file_is_current(self):
        self.assertEqual(bct.OUT.read_text(encoding="utf-8"), bct.render(), "run python scripts/build_company_templates.py")

    def test_roles_have_training_packs(self):
        packs = {p.read_text(encoding="utf-8").split("\n")[1].split(": ", 1)[1].strip()
                 for p in (ROOT / "roles").glob("*.md") if not p.name.startswith("_") and p.name != "README.md"}
        for t in bct.templates():
            for r in t["team"]:
                self.assertIn(r["role"], packs, f"{t['id']}: {r['role']}")


if __name__ == "__main__":
    unittest.main()
