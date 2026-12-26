"""Verify generated documentation and its runtime instructions."""
import hashlib
import json
import pathlib
import re
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from render_docs import published_issue_urls, render


class PublicationLinkTests(unittest.TestCase):
    def test_partial_publication_links_recorded_objects_only(self):
        base = "https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/"
        documents = render(publication_data={"issue_urls": {
            "LB": base + "71",
            "LB-01": base + "82",
            "LB-01.01": base + "104",
        }})
        delivery = documents["docs/DELIVERY_PLAN.md"]
        self.assertIn(f"[Program]({base}71)", delivery)
        self.assertIn(f"| [LB-01]({base}82) |", delivery)
        self.assertIn(f"### [LB-01: Product charter and contribution governance]({base}82)", delivery)
        self.assertIn(f"#### [LB-01.01: Define audiences, journeys and success]({base}104)", delivery)
        self.assertIn("#### LB-01.02: Approve metric and recognition policy", delivery)
        self.assertNotIn("[LB-01.02:", delivery)

    def test_url_and_html_url_records_are_supported(self):
        url = "https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/1"
        self.assertEqual({"LB": url}, published_issue_urls({"issue_urls": {"LB": {"url": url, "number": 1}}}))
        self.assertEqual({"LB": url}, published_issue_urls({"issue_urls": {"LB": {"html_url": url}}}))

    def test_non_issue_and_injected_urls_are_rejected(self):
        for url in ["https://example.org/issues/1", "javascript:alert(1)", "https://github.com/o/r/issues/0", "https://github.com/o/r/issues/1?token=secret"]:
            with self.subTest(url=url), self.assertRaises(ValueError):
                published_issue_urls({"issue_urls": {"LB": url}})


class ReadmeRuntimeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.readme = render()["README.md"]
        cls.runtime_guide = (ROOT / "docs/runtime-foundation.md").read_text(encoding="utf-8")

    def test_worker_startup_links_to_approved_host_instructions(self):
        for doc, link in [
            (self.readme, "docs/worker-entrypoint.md"),
            (self.runtime_guide, "worker-entrypoint.md"),
        ]:
            with self.subTest(link=link):
                self.assertNotIn("npm run dev:worker", doc)
                self.assertIn(f"]({link})", doc)
                self.assertIn("approved host", doc)

    def test_database_startup_waits_for_tcp_health(self):
        for doc in (self.readme, self.runtime_guide):
            self.assertIn("docker compose up --wait db && npm run db:migrate", doc)

        compose = (ROOT / "compose.yaml").read_text(encoding="utf-8")
        self.assertRegex(compose, r'pg_isready", "-h", "127\.0\.0\.1", "-U"')

    def test_validation_requires_clean_disposable_database(self):
        for doc in (self.readme, self.runtime_guide):
            command = next(line for line in doc.splitlines() if "`npm run db:validate`" in line)
            self.assertRegex(command.lower(), r"appl(?:y|ies) migrations, rolls? back the last one, and reappl(?:y|ies) it")
            self.assertIn("`DATABASE_URL`", command)
            self.assertIn("clean disposable", command)

    def test_repository_layout_identifies_separate_webhook_receiver(self):
        service = next(line for line in self.readme.splitlines() if line.startswith("| `apps/service` |"))
        ingestion = next(line for line in self.readme.splitlines() if line.startswith("| `packages/ingestion` |"))
        self.assertIn("read API", service)
        self.assertIn("revision notices", service)
        self.assertNotIn("webhook", service)
        self.assertIn("webhook receiver", ingestion)
        self.assertIn("](packages/ingestion/README.md#http-and-worker-runtime)", ingestion)


def sha256_file(path):
    return hashlib.sha256((ROOT / path).read_bytes()).hexdigest()


class ShowcaseTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.readme = render()["README.md"]
        cls.config = (ROOT / ".github/showcase.yml").read_text(encoding="utf-8")
        stamp = ROOT / "docs/images/.showcase.json"
        cls.stamp = json.loads(stamp.read_text(encoding="utf-8"))

    def test_node_badge_and_showcase_chip_match_supported_major(self):
        package = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
        major = re.fullmatch(r">=(\d+) <(\d+)", package["engines"]["node"])
        self.assertIsNotNone(major)
        self.assertEqual(int(major[1]) + 1, int(major[2]))
        label = f"Node {major[1]} LTS"
        self.assertIn(f"![{label}]", self.readme)
        self.assertIn(f"/badge/node-{major[1]}%20LTS-", self.readme)
        self.assertIn(f'"{label}"', self.config)
        self.assertEqual(
            ["Project 6", label, "TypeScript", "MIT"],
            [chip["text"] for chip in self.stamp["outputs"]["banner.png"]["chips"]],
        )
        for filename in ("banner.png", "card.svg"):
            path = f"docs/images/{filename}"
            checksum = sha256_file(path)
            self.assertEqual(checksum, self.stamp["outputs"][filename]["sha256"])
            self.assertEqual(checksum, self.stamp["evidence"]["outputs"][path]["sha256"])

    def test_readme_has_one_generator(self):
        self.assertRegex(self.config, r"(?m)^readme:\n  managed: false$")
        self.assertNotIn("<!-- showcase:", self.readme)
        self.assertTrue(self.readme.startswith('<p align="center">\n  <img src="docs/images/banner.png"'))
        self.assertNotIn("README.md", self.stamp["provenance"]["surfaces"])
        self.assertNotIn("README.md", self.stamp["evidence"]["outputs"])

    def test_social_preview_provenance_matches_checked_in_png(self):
        path = "assets/social-preview.png"
        record = json.loads((ROOT / "assets/social-preview.provenance.json").read_text(encoding="utf-8"))
        self.assertEqual(path, record["path"])
        self.assertEqual(sha256_file(path), record["sha256"])
        inputs = record["inputs"]
        self.assertEqual("Pick-Your-AI/pick-your-ai-leaderboard", inputs["repository"])
        self.assertEqual("infrastructure", inputs["type"])
        self.assertIn(inputs["description"], self.readme)
        self.assertEqual(sha256_file(inputs["icon"]["path"]), inputs["icon"]["sha256"])


if __name__ == "__main__":
    unittest.main()
