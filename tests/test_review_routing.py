"""Offline assertions for this repository's intentionally simple CODEOWNERS map."""
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]


def rules():
    result = []
    for line in (ROOT / ".github/CODEOWNERS").read_text().splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        pattern, *owners = line.split()
        result.append((pattern, owners))
    return result


def matching_rule(path):
    """Return the last matching (pattern, owners) pair, as GitHub applies CODEOWNERS."""
    match = None
    for pattern, owners in rules():
        if pattern == "*" or (pattern.endswith("/") and ("/" + path).startswith(pattern)) or pattern == "/" + path:
            match = (pattern, owners)
    return match


def owner_for(path):
    match = matching_rule(path)
    return match[1] if match else None


# Paths changed by the ready, non-maintainer metrics PR #598, which GitHub
# routed to the designated owner "as a code owner" (see docs/review-routing.md).
OBSERVED_METRICS_PATHS = ["packages/metrics/src/engine.ts", "packages/metrics/test/engine.test.js"]
OBSERVED_BASE_REVISION = "dffe842e64472f322e65a9e22d3c3781bbc3a98e"


class ReviewRoutingTests(unittest.TestCase):
    def test_valid_bounded_patterns_and_verified_maintainer(self):
        mapping = rules()
        self.assertEqual(mapping[0], ("*", ["@CompleteDotTech"]))
        self.assertEqual(len({pattern for pattern, _ in mapping}), len(mapping))
        for pattern, owners in mapping:
            self.assertTrue(pattern == "*" or pattern.startswith("/"))
            self.assertFalse(any(char in pattern for char in "![]\\"))
            if pattern != "*":
                self.assertNotIn("*", pattern)
                self.assertTrue((ROOT / pattern.strip("/")).exists(), pattern)
            self.assertEqual(owners, ["@CompleteDotTech"])

    def test_specialties_and_review_configuration_remain_routed(self):
        for path in [
            "packages/metrics/src/v1/registry.json", "packages/contracts/src/v1/schemas.ts",
            "planning/metrics-and-ingestion.json", "planning/metric-backlog-coverage.json",
            "packages/github/src/normalizers.ts", "packages/ingestion/src/index.ts",
            "apps/pipeline/src/runtime.mjs", "apps/worker/src/index.mjs",
            "apps/web/src/remote/App.tsx", "apps/service/src/app.ts",
            "apps/controls/src/server.mjs", "SECURITY.md", "infra/db/migrate.mjs",
            ".github/CODEOWNERS", ".github/workflows/future.yml", "new/unclassified/file.txt",
        ]:
            with self.subTest(path=path):
                self.assertEqual(owner_for(path), ["@CompleteDotTech"])


    def test_observed_metrics_change_uses_the_metrics_rule_not_the_fallback(self):
        for path in OBSERVED_METRICS_PATHS:
            with self.subTest(path=path):
                self.assertTrue((ROOT / path).exists(), path)
                self.assertEqual(matching_rule(path), ("/packages/metrics/", ["@CompleteDotTech"]))

    def test_unrouted_path_falls_back_to_the_catch_all(self):
        self.assertEqual(matching_rule("new/unclassified/file.txt"), ("*", ["@CompleteDotTech"]))

    def test_observed_owner_request_receipt_stays_documented(self):
        doc = (ROOT / "docs/review-routing.md").read_text()
        self.assertIn("## Observed owner request", doc)
        self.assertIn("https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/pull/598", doc)
        self.assertIn(f"/blob/{OBSERVED_BASE_REVISION}/.github/CODEOWNERS#L8", doc)
        self.assertIn("/codeowners/errors", doc)
        self.assertIn('"as a code owner"', doc)
        for path in OBSERVED_METRICS_PATHS:
            self.assertIn(f"`{path}`", doc)
        # The receipt must not overstate what a review request proves.
        self.assertIn("It does not show an approval", doc)


if __name__ == "__main__":
    unittest.main()
