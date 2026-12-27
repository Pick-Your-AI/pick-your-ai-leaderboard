import json
import re
import shlex
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW_PATH = ROOT / ".github/workflows/runtime-ci.yml"
SHARD_SCRIPT = ROOT / "scripts/run-test-shard.mjs"
PACKAGE_JSON = ROOT / "package.json"

# The README promises that these checks need only Python. The two tests that call fs.globSync
# (Node 22 or newer) are skipped without it; the preflight job runs them on Node 24.
HAS_GLOB_SYNC = shutil.which("node") is not None and subprocess.run(
    ["node", "-e", "require('node:fs').globSync.length"], capture_output=True, check=False
).returncode == 0
needs_glob_sync = unittest.skipUnless(HAS_GLOB_SYNC, "needs Node 22 or newer")


def _expand_braces(pattern: str) -> list[str]:
    match = re.search(r"\{([^{}]+)\}", pattern)
    if not match:
        return [pattern]
    prefix = pattern[: match.start()]
    suffix = pattern[match.end() :]
    expanded = []
    for option in match.group(1).split(","):
        expanded.extend(_expand_braces(f"{prefix}{option}{suffix}"))
    return expanded


class RuntimeCiShardingTests(unittest.TestCase):
    def test_runtime_ci_preserves_workflow_name_and_pins_actions(self):
        text = WORKFLOW_PATH.read_text(encoding="utf-8")
        self.assertIn("name: Runtime scaffold checks", text)
        self.assertIn("shard: [1, 2, 3, 4]", text)
        self.assertIn("PIPELINE_SCOPE_STORAGE_TEST_DATABASE_URL:", text)
        self.assertIn("node scripts/run-test-shard.mjs --shard ${{ matrix.shard }} --total 4", text)

        uses_refs = re.findall(r"uses:\s*([^\s#]+)", text)
        self.assertTrue(uses_refs)
        for ref in uses_refs:
            self.assertRegex(
                ref,
                r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+@[0-9a-f]{40}$",
                f"Unpinned action reference in runtime-ci.yml: {ref}",
            )

    @needs_glob_sync
    def test_shard_script_partitions_all_tests_disjointly_and_spreads_postgres_storage_tests(self):
        shards = []
        for shard in range(1, 5):
            proc = subprocess.run(
                ["node", str(SHARD_SCRIPT), "--shard", str(shard), "--total", "4", "--dry-run"],
                cwd=ROOT,
                capture_output=True,
                text=True,
                check=True,
            )
            files = [line.strip() for line in proc.stdout.splitlines() if line.strip()]
            self.assertTrue(files, f"Shard {shard} should not be empty")
            shards.append(set(files))

        combined = set().union(*shards)
        total_count = sum(len(s) for s in shards)
        self.assertEqual(len(combined), total_count, "Shards must be pairwise disjoint")
        self.assertGreaterEqual(total_count, 400)

        pg_storage_files = [
            "apps/pipeline/test/scan-storage-migration.test.mjs",
            "apps/pipeline/test/scope-retirement-compatibility.test.mjs",
            "apps/pipeline/test/scope-storage.test.mjs",
        ]
        shard_indices = []
        for target in pg_storage_files:
            matching = [idx for idx, s in enumerate(shards) if target in s]
            self.assertEqual(len(matching), 1, f"{target} must appear in exactly one shard")
            shard_indices.append(matching[0])
        self.assertEqual(
            len(set(shard_indices)),
            len(pg_storage_files),
            "PostgreSQL storage tests should be spread across distinct shards",
        )

    def test_checks_gate_job_requires_preflight_and_test_success(self):
        text = WORKFLOW_PATH.read_text(encoding="utf-8")
        self.assertRegex(text, r"(?m)^  preflight:\s*$")
        self.assertRegex(
            text,
            r"(?ms)^  test:\n(?:    [^\n]+\n)*?    needs:\s*preflight\b",
        )
        checks_match = re.search(
            r"(?ms)^  checks:\n(?P<body>(?:    [^\n]*\n|\n)*)",
            text,
        )
        self.assertIsNotNone(checks_match, "Final checks gate job must exist")
        checks_body = checks_match.group("body")
        self.assertRegex(checks_body, r"(?m)^    if:\s*always\(\)\s*$")
        self.assertRegex(
            checks_body,
            r"(?m)^    needs:\s*\[preflight,\s*test\]\s*$",
        )
        self.assertIn("needs.preflight.result", checks_body)
        self.assertIn("needs.test.result", checks_body)
        self.assertIn("!= \"success\"", checks_body)

    @needs_glob_sync
    def test_package_json_test_patterns_match_shard_script(self):
        pkg = json.loads(PACKAGE_JSON.read_text(encoding="utf-8"))
        tokens = shlex.split(pkg["scripts"]["test"])
        self.assertEqual(tokens[:2], ["node", "--test"])
        pkg_globs = [token for token in tokens[2:] if not token.startswith("-")]
        expanded_pkg_globs = sorted(
            pattern
            for raw in pkg_globs
            for pattern in _expand_braces(raw)
        )

        shard_text = SHARD_SCRIPT.read_text(encoding="utf-8")
        globs_match = re.search(
            r"const TEST_GLOBS = \[(?P<body>.*?)\];",
            shard_text,
            re.DOTALL,
        )
        self.assertIsNotNone(globs_match, "TEST_GLOBS must be defined in run-test-shard.mjs")
        shard_globs = sorted(re.findall(r'"([^"]+)"', globs_match.group("body")))
        self.assertEqual(
            expanded_pkg_globs,
            shard_globs,
            "package.json scripts.test patterns must match TEST_GLOBS in run-test-shard.mjs",
        )

        node_script = (
            "import { globSync } from 'node:fs';"
            "const patterns = JSON.parse(process.argv[1]);"
            "const files = new Set();"
            "for (const p of patterns) {"
            "  for (const m of globSync(p)) files.add(m.replaceAll('\\\\', '/'));"
            "}"
            "console.log(JSON.stringify([...files].sort()));"
        )
        pkg_proc = subprocess.run(
            ["node", "--input-type=module", "-e", node_script, json.dumps(pkg_globs)],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=True,
        )
        pkg_files = set(json.loads(pkg_proc.stdout))

        shard_files = set()
        for shard in range(1, 5):
            proc = subprocess.run(
                ["node", str(SHARD_SCRIPT), "--shard", str(shard), "--total", "4", "--dry-run"],
                cwd=ROOT,
                capture_output=True,
                text=True,
                check=True,
            )
            shard_files.update(line.strip() for line in proc.stdout.splitlines() if line.strip())

        self.assertEqual(
            pkg_files,
            shard_files,
            "Files matched by npm test must match the union of all 4 shards",
        )


if __name__ == "__main__":
    unittest.main()
