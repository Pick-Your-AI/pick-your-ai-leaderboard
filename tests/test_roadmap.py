"""Check the roadmap's release sequence against its evidence baseline."""
import json
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[1]


class RoadmapReleaseTests(unittest.TestCase):
    def test_release_phases_and_final_acceptance_evidence(self):
        roadmap = (ROOT / "ROADMAP.md").read_text()
        section = roadmap.split("## Release gates\n", 1)[1].split("\n## ", 1)[0]
        entries = re.findall(r"^\d+\. \*\*(.+?)\*\* — (.+)$", section, re.MULTILINE)
        manifest = json.loads((ROOT / "planning/release-manifest.json").read_text())
        self.assertEqual([phase["phase"] for phase in manifest["phases"]],
                         [name for name, _ in entries])
        acceptance = entries[-1][1]
        for requirement in ("every in-scope work package accepted",
                            "reviewed owner decision", "reason",
                            "enabled-capability manifest reconciled",
                            "operations handoff accepted"):
            with self.subTest(requirement=requirement):
                self.assertIn(requirement, acceptance)


if __name__ == "__main__":
    unittest.main()
