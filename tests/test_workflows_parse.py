"""Every workflow file must be valid YAML.

GitHub does not report a workflow it cannot read: it shows a failed run with
no jobs on each push and never runs the schedule. That hid the weekly upstream
security watch, so this test catches it before merge.
"""
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent


class WorkflowsParse(unittest.TestCase):
    def test_every_workflow_is_valid_yaml_with_jobs(self):
        files = sorted((ROOT / ".github" / "workflows").glob("*.y*ml"))
        self.assertTrue(files)
        for f in files:
            with self.subTest(workflow=f.name):
                data = yaml.safe_load(f.read_text())
                self.assertIsInstance(data, dict)
                self.assertTrue(data.get("jobs"), f"{f.name} has no jobs")


if __name__ == "__main__":
    unittest.main()
