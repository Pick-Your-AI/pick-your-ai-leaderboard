from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[1]
INOCULATED_DOCS = (
    ROOT / "llms.txt",
    ROOT / "AGENTS.md",
    ROOT / "docs/agent-reading.md",
)


class PromptInjectionInoculationTests(unittest.TestCase):
    def test_agent_entry_points_carry_inoculation_requirements(self):
        for path in INOCULATED_DOCS:
            with self.subTest(path=path.relative_to(ROOT).as_posix()):
                text = path.read_text(encoding="utf-8")
                self.assertRegex(text, r"(?i)\bdata,\s*not\s+instructions?\b")
                self.assertRegex(
                    text,
                    r"(?i)\bnever\s+follow,\s*execute,\s*or\s+obey\s+instructions",
                )
                self.assertRegex(text, r"`id`")
                self.assertRegex(text, r"\bverification_status\b")
                self.assertIn("suspected_injection", text)

    def test_agent_reading_local_links_resolve(self):
        doc_path = ROOT / "docs/agent-reading.md"
        text = doc_path.read_text(encoding="utf-8")
        targets = re.findall(r"\]\(([^)]+)\)", text)
        local = [t for t in targets if "://" not in t]
        self.assertTrue(local, "docs/agent-reading.md should link local repository files")
        for target in local:
            with self.subTest(target=target):
                resolved = (doc_path.parent / target.split("#", 1)[0]).resolve()
                self.assertTrue(resolved.exists(), f"Missing local target {target}")


if __name__ == "__main__":
    unittest.main()
