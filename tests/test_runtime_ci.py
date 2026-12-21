import re
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW_PATH = ROOT / ".github/workflows/runtime-ci.yml"
SHARD_SCRIPT = ROOT / "scripts/run-test-shard.mjs"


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


if __name__ == "__main__":
    unittest.main()
