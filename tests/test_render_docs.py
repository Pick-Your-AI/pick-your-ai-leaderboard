"""Verify generated documentation and its runtime instructions."""
from datetime import datetime
import hashlib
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

    @unittest.skipUnless(shutil.which("bash"), "requires Bash to run the documented startup blocks")
    def test_database_startup_copies_sample_only_when_env_is_missing(self):
        for name, doc in (("README", self.readme), ("runtime guide", self.runtime_guide)):
            with self.subTest(doc=name), tempfile.TemporaryDirectory() as directory:
                blocks = re.findall(r"```bash\n(.*?)\n```", doc, flags=re.DOTALL)
                startup = next(block for block in blocks if "npm run db:migrate" in block)
                command = ["bash", "-c", "docker() { :; }\nnpm() { :; }\n" + startup]
                sample = "SERVICE_PORT=3001\n"
                custom = "SERVICE_PORT=3010\n"
                root = pathlib.Path(directory)
                (root / ".env.example").write_text(sample, encoding="utf-8")
                env = root / ".env"

                subprocess.run(command, cwd=root, check=True)
                self.assertEqual(sample, env.read_text(encoding="utf-8"))

                env.write_text(custom, encoding="utf-8")
                subprocess.run(command, cwd=root, check=True)
                self.assertEqual(custom, env.read_text(encoding="utf-8"))

    def test_quick_start_explains_prototype_and_api_rankings(self):
        quick_start = self.readme.split("\n## Quick Start\n", 1)[1].split("\n## ", 1)[0]
        after_dev_commands = quick_start.split("npm run dev:web", 1)[1].split("```", 1)[1]
        self.assertRegex(
            after_dev_commands,
            r"\[[^\]\n]*fictional[^\]\n]*\]\(http://127\.0\.0\.1:5173/prototype\?ui=prototype\)",
        )
        self.assertRegex(after_dev_commands, r"default API mode[^.]*unavailable[^.]*approved public snapshot source")
        self.assertIn("Migrations and fixture seeding only prepare the local database", after_dev_commands)

    def test_validation_requires_clean_disposable_database(self):
        for doc in (self.readme, self.runtime_guide):
            command = next(line for line in doc.splitlines() if "`npm run db:validate`" in line)
            self.assertRegex(command.lower(), r"appl(?:y|ies) migrations, rolls? back the last one, and reappl(?:y|ies) it")
            self.assertIn("`DATABASE_URL`", command)
            self.assertIn("clean disposable", command)

    def test_web_api_base_uses_vite_environment(self):
        for name, doc in (("README", self.readme), ("runtime guide", self.runtime_guide)):
            with self.subTest(doc=name):
                setting = next(line for line in doc.splitlines() if "`VITE_PUBLIC_API_BASE`" in line)
                self.assertIn("shell", setting)
                self.assertIn("`apps/web/.env.local`", setting)
                self.assertIn("root `.env`", doc)
                self.assertIn("`/api/v1`", setting)

    def test_controls_callback_uses_the_hosts_https_origin(self):
        template = (ROOT / ".env.example").read_text(encoding="utf-8")
        section = self.readme.split("\n## Configuration\n", 1)[1].split("\n## ", 1)[0]
        for name in ("PUBLIC_ORIGIN", "CONTROLS_OAUTH_CALLBACK"):
            with self.subTest(name=name):
                self.assertNotIn(f"| `{name}` |", section)
                self.assertRegex(template, rf"(?m)^# {name}=")
                self.assertIn(f"`{name}`", section)
        controls = next(line for line in section.splitlines() if "`CONTROLS_OAUTH_CALLBACK`" in line)
        self.assertIn("examples", controls)
        self.assertIn("exact HTTPS origin", controls)
        self.assertIn("`${origin}/controls/auth/callback`", controls)
        self.assertIn("](docs/contributor-controls.md#integration)", controls)

    def test_database_commands_document_required_opt_ins(self):
        for script, opt_in in (
            ("db:rollback", "ALLOW_LOCAL_DB_ROLLBACK=1"),
            ("db:seed:synthetic", "ALLOW_SYNTHETIC_FIXTURES=1"),
        ):
            with self.subTest(script=script):
                row = next(line for line in self.readme.splitlines() if line.startswith("| ") and script in line)
                command = f"{opt_in} npm run {script}"
                self.assertTrue(row.startswith(f"| `{command}` |"), row)
                self.assertIn(command, self.runtime_guide)

    def test_browser_command_documents_pinned_chromium_setup(self):
        row = next(line for line in self.readme.splitlines() if line.startswith("| `npm run test:browser` |"))
        self.assertIn("`npx --no-install playwright install chromium` first", row)
        self.assertIn("](docs/ui-validation.md#run-locally-or-on-a-fork)", row)

    def test_wall_soak_command_documents_headful_setup(self):
        row = next(line for line in self.readme.splitlines() if line.startswith("| ") and "npm run test:wall-soak" in line)
        self.assertTrue(row.startswith("| `WALL_SOAK_HEADFUL=1 npm run test:wall-soak` |"), row)
        self.assertIn("](docs/public-wall-soak.md)", row)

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


def showcase_fingerprint(config_sha256, inputs, skill_version):
    payload = {"config_sha256": config_sha256, "inputs": inputs, "skill_version": skill_version}
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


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
        chips = self.stamp["outputs"]["banner.png"]["chips"]
        self.assertEqual([label], [chip["text"] for chip in chips if chip["text"].startswith("Node ")])

    def test_readme_has_one_generator(self):
        self.assertRegex(self.config, r"(?m)^readme:\n  managed: false$")
        self.assertNotIn("<!-- showcase:", self.readme)
        self.assertTrue(self.readme.startswith('<p align="center">\n  <img src="docs/images/banner.png"'))
        self.assertNotIn("README.md", self.stamp["provenance"]["surfaces"])
        self.assertNotIn("README.md", self.stamp["evidence"]["outputs"])

    def test_showcase_provenance_matches_published_format(self):
        stamp = self.stamp
        provenance = stamp["provenance"]
        # Required and allowed fields from github-showcase-skill's provenance.schema.json.
        self.assertEqual(set(provenance), {
            "fingerprint", "first_run_at", "last_changed_at", "last_run_at", "publisher",
            "run_count", "skill", "skill_url", "skill_version", "standard", "surfaces", "target",
        })
        self.assertEqual(provenance["skill"], "github-showcase-skill")
        self.assertEqual(provenance["skill_url"], "https://github.com/CompleteTech-Skills/github-showcase-skill")
        self.assertEqual(provenance["publisher"], "CompleteTech LLC")
        self.assertEqual(provenance["skill_version"], stamp["skill_version"])
        self.assertEqual(provenance["standard"], stamp["standard"])
        self.assertEqual(provenance["target"], {
            "kind": "repo", "id": f"{stamp['inputs']['owner']}/{stamp['inputs']['repo']}",
        })
        self.assertIs(type(provenance["run_count"]), int)
        self.assertGreaterEqual(provenance["run_count"], 1)
        times = [
            datetime.strptime(provenance[key], "%Y-%m-%dT%H:%M:%SZ")
            for key in ("first_run_at", "last_changed_at", "last_run_at")
        ]
        self.assertEqual(times, sorted(times))

    def test_offline_showcase_refresh_preserves_verified_run_history(self):
        record = ROOT / "docs/images/showcase-local-render.provenance.json"
        local_render = json.loads(record.read_text(encoding="utf-8"))
        source_run = local_render["source_run"]
        provenance = self.stamp["provenance"]
        recorded_at = datetime.fromisoformat(local_render["stamp_refresh"]["recorded_at"])
        last_run_at = datetime.fromisoformat(provenance["last_run_at"])

        self.assertEqual(source_run["first_run_at"], provenance["first_run_at"])
        if last_run_at > recorded_at:
            self.assertGreater(provenance["run_count"], source_run["run_count"])
            return

        for field in ("last_run_at", "last_changed_at", "run_count"):
            with self.subTest(field=field):
                self.assertEqual(source_run[field], provenance[field])

    def test_showcase_stamp_fingerprints_current_render_inputs(self):
        stamp = self.stamp
        evidence = stamp["evidence"]
        current_inputs = stamp["inputs"]
        self.assertEqual(sha256_file(".github/showcase.yml"), current_inputs["override_sha256"])
        self.assertEqual(sha256_file("assets/icon.png"), current_inputs["icon_sha256"])
        self.assertEqual(current_inputs, evidence["inputs"])
        self.assertEqual(stamp["config_sha256"], evidence["config_sha256"])
        self.assertEqual([], evidence["missing"])
        self.assertFalse(evidence["pending_jobs"])

        fingerprint = showcase_fingerprint(stamp["config_sha256"], current_inputs, stamp["skill_version"])
        self.assertEqual(fingerprint, stamp["fingerprint"])
        self.assertEqual(fingerprint, stamp["provenance"]["fingerprint"])
        filenames = ("banner.png", "card.svg")
        surfaces = [f"docs/images/{filename}" for filename in filenames]
        self.assertCountEqual(surfaces, stamp["provenance"]["surfaces"])
        self.assertCountEqual(surfaces, evidence["outputs"])
        self.assertCountEqual(filenames, stamp["outputs"])
        for filename in filenames:
            with self.subTest(output=filename):
                path = f"docs/images/{filename}"
                output = stamp["outputs"][filename]
                checksum = sha256_file(path)
                self.assertEqual(checksum, output["sha256"])
                self.assertEqual(checksum, evidence["outputs"][path]["sha256"])
                self.assertEqual(fingerprint, output["fingerprint"])
                self.assertEqual((ROOT / path).stat().st_size, output["bytes"])


class ShowcaseRenderHistoryTests(unittest.TestCase):
    def test_showcase_local_render_records_historical_outputs_and_inputs(self):
        record = ROOT / "docs/images/showcase-local-render.provenance.json"
        local_render = json.loads(record.read_text(encoding="utf-8"))
        self.assertRegex(local_render["render_commit"], r"^[0-9a-f]{40}$")
        self.assertRegex(local_render["source_commit"], r"^[0-9a-f]{40}$")
        paths = ("docs/images/banner.png", "docs/images/card.svg")
        for key in ("outputs", "source_outputs"):
            self.assertCountEqual(paths, local_render[key])
            for path in paths:
                self.assertRegex(local_render[key][path]["sha256"], r"^[0-9a-f]{64}$")

        for key in ("override", "font"):
            self.assertRegex(local_render[key]["sha256"], r"^[0-9a-f]{64}$")
        self.assertNotEqual(local_render["override"]["sha256"], local_render["source_inputs"]["override_sha256"])

        source_fingerprint = showcase_fingerprint(
            local_render["source_config_sha256"], local_render["source_inputs"],
            local_render["source_run"]["skill_version"],
        )
        self.assertEqual(source_fingerprint, local_render["source_fingerprint"])

    def test_social_preview_provenance_matches_checked_in_png(self):
        path = "assets/social-preview.png"
        record = json.loads((ROOT / "assets/social-preview.provenance.json").read_text(encoding="utf-8"))
        self.assertEqual(path, record["path"])
        self.assertEqual(sha256_file(path), record["sha256"])
        inputs = record["inputs"]
        self.assertEqual("Pick-Your-AI/pick-your-ai-leaderboard", inputs["repository"])
        self.assertEqual("infrastructure", inputs["type"])
        self.assertTrue(inputs["description"].strip())
        self.assertRegex(inputs["icon"]["sha256"], r"^[0-9a-f]{64}$")


if __name__ == "__main__":
    unittest.main()
