"""Offline verification tests for Epic #630 3-repo label-coverage reconciliation."""
from __future__ import annotations

import copy
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

from reconcile_label_coverage import (  # noqa: E402
    DEFAULT_PILOT_REPOSITORIES,
    EXIT_INVALID_INPUT,
    EXIT_PASS,
    EXIT_VIOLATION,
    ReconciliationInputError,
    canonical_sha256,
    classify_labeler_actor,
    is_area_label,
    main,
    reconcile_bundle,
)

SNAPSHOT_AT = "2026-12-25T00:00:00Z"


def _make_pilot_bundle() -> dict:
    """Build a synthetic 3-repo pilot bundle matching Android, Apple, and Website."""
    android_slug = "Pick-Your-AI/pick-your-ai-android"
    apple_slug = "Pick-Your-AI/pick-your-ai-apple"
    website_slug = "Pick-Your-AI/pick-your-ai-website"

    android_snapshot = {
        "repositoryId": 1422897313,
        "repository": android_slug,
        "isPrivate": False,
        "visibility": "PUBLIC",
        "snapshotAt": SNAPSHOT_AT,
        "items": [
            {
                "number": 10,
                "kind": "issue",
                "state": "open",
                "createdAt": "2026-12-20T00:00:00Z",
                "labels": ["area:ui"],
                "areaLabelEvents": [
                    {
                        "label": "area:ui",
                        "createdAt": "2026-12-20T00:05:00Z",
                        "actor": {"login": "pya-triage-jev[bot]", "type": "Bot"},
                    },
                    # Post-cutoff event must be excluded from breakdown.
                    {
                        "label": "area:perf",
                        "createdAt": "2026-12-25T00:00:01Z",
                        "actor": {"login": "alice", "type": "User"},
                    },
                ],
            },
            {
                "number": 11,
                "kind": "issue",
                "state": "open",
                "createdAt": "2026-12-21T00:00:00Z",
                "labels": ["bug"],
                "areaLabelEvents": [],
            },
            {
                "number": 12,
                "kind": "pull_request",
                "state": "open",
                "createdAt": "2026-12-22T00:00:00Z",
                "labels": ["area:build"],
                "areaLabelEvents": [
                    {
                        "label": "area:build",
                        "createdAt": "2026-12-22T01:00:00Z",
                        "actor": {"login": "alice", "type": "User"},
                    },
                ],
            },
            # Closed item must be excluded.
            {
                "number": 13,
                "kind": "issue",
                "state": "closed",
                "createdAt": "2026-12-19T00:00:00Z",
                "labels": [],
                "areaLabelEvents": [],
            },
            # Post-cutoff item must be excluded.
            {
                "number": 14,
                "kind": "issue",
                "state": "open",
                "createdAt": "2026-12-25T01:00:00Z",
                "labels": [],
                "areaLabelEvents": [],
            },
        ],
    }

    apple_snapshot = {
        "repositoryId": 1422897390,
        "repository": apple_slug,
        "isPrivate": False,
        "visibility": "PUBLIC",
        "snapshotAt": SNAPSHOT_AT,
        "items": [
            {
                "number": 20,
                "kind": "issue",
                "state": "open",
                "createdAt": "2026-12-20T00:00:00Z",
                "labels": ["area:swift", "area:accessibility"],
                "areaLabelEvents": [
                    {
                        "label": "area:swift",
                        "createdAt": "2026-12-20T00:10:00Z",
                        "actor": {"login": "pya-triage-jev", "__typename": "Bot"},
                    },
                    {
                        "label": "area:accessibility",
                        "createdAt": "2026-12-20T00:11:00Z",
                        "actor": {"login": "pya-automation", "type": "User", "serviceAccount": True},
                    },
                ],
            },
            {
                "number": 21,
                "kind": "pull_request",
                "state": "open",
                "createdAt": "2026-12-21T00:00:00Z",
                "labels": ["docs"],
                "areaLabelEvents": [],
            },
        ],
    }

    website_snapshot = {
        "repositoryId": 1422238606,
        "repository": website_slug,
        "isPrivate": False,
        "visibility": "PUBLIC",
        "snapshotAt": SNAPSHOT_AT,
        "items": [
            {
                "number": 30,
                "kind": "issue",
                "state": "open",
                "createdAt": "2026-12-20T00:00:00Z",
                "labels": ["area:docs"],
                "areaLabelEvents": [
                    {
                        "label": "area:docs",
                        "createdAt": "2026-12-20T00:15:00Z",
                        "actor": None,
                    },
                ],
            },
            {
                "number": 31,
                "kind": "issue",
                "state": "open",
                "createdAt": "2026-12-21T00:00:00Z",
                "labels": ["[vocab]"],
                "areaLabelEvents": [],
            },
            {
                "number": 32,
                "kind": "pull_request",
                "state": "open",
                "createdAt": "2026-12-22T00:00:00Z",
                "labels": ["area:deploy"],
                "areaLabelEvents": [
                    {
                        "label": "area:deploy",
                        "createdAt": "2026-12-22T00:20:00Z",
                        "actor": {"login": "pya-triage-jev[bot]", "type": "Bot"},
                    },
                ],
            },
        ],
    }

    leaderboard_outputs = {
        android_slug: {
            "open_items_area_coverage": {
                "metricId": "open_items_area_coverage",
                "rankingEligible": False,
                "contributorCredit": False,
                "repository": android_slug,
                "repositoryId": 1422897313,
                "snapshotAt": SNAPSHOT_AT,
                "openItems": 3,
                "openIssues": 2,
                "openPullRequests": 1,
                "coveredItems": 2,
                "coveredIssues": 1,
                "coveredPullRequests": 1,
                "coverageShare": 2 / 3,
                "labelerBreakdown": {
                    "human": 1,
                    "triageJevBot": 1,
                    "otherAutomation": 0,
                    "unknown": 0,
                },
            },
            "open_items_needing_triage": {
                "metricId": "open_items_needing_triage",
                "rankingEligible": False,
                "contributorCredit": False,
                "repository": android_slug,
                "snapshotAt": SNAPSHOT_AT,
                "count": 1,
                "items": [
                    {
                        "number": 11,
                        "kind": "issue",
                        "title": "Synthetic unlabeled Android issue",
                        "url": f"https://github.com/{android_slug}/issues/11",
                        "owners": [],
                    },
                ],
            },
        },
        apple_slug: {
            "open_items_area_coverage": {
                "metricId": "open_items_area_coverage",
                "rankingEligible": False,
                "contributorCredit": False,
                "repository": apple_slug,
                "repositoryId": 1422897390,
                "snapshotAt": SNAPSHOT_AT,
                "openItems": 2,
                "openIssues": 1,
                "openPullRequests": 1,
                "coveredItems": 1,
                "coveredIssues": 1,
                "coveredPullRequests": 0,
                "coverageShare": 0.5,
                "labelerBreakdown": {
                    "human": 0,
                    "triageJevBot": 1,
                    "otherAutomation": 1,
                    "unknown": 0,
                },
            },
            "open_items_needing_triage": {
                "metricId": "open_items_needing_triage",
                "rankingEligible": False,
                "contributorCredit": False,
                "repository": apple_slug,
                "snapshotAt": SNAPSHOT_AT,
                "count": 1,
                "items": [
                    {
                        "number": 21,
                        "kind": "pull_request",
                        "title": "Synthetic unlabeled Apple PR",
                        "url": f"https://github.com/{apple_slug}/pull/21",
                        "owners": ["bob"],
                    },
                ],
            },
        },
        website_slug: {
            "open_items_area_coverage": {
                "metricId": "open_items_area_coverage",
                "rankingEligible": False,
                "contributorCredit": False,
                "repository": website_slug,
                "repositoryId": 1422238606,
                "snapshotAt": SNAPSHOT_AT,
                "openItems": 3,
                "openIssues": 2,
                "openPullRequests": 1,
                "coveredItems": 2,
                "coveredIssues": 1,
                "coveredPullRequests": 1,
                "coverageShare": 2 / 3,
                "labelerBreakdown": {
                    "human": 0,
                    "triageJevBot": 1,
                    "otherAutomation": 0,
                    "unknown": 1,
                },
            },
            "open_items_needing_triage": {
                "metricId": "open_items_needing_triage",
                "rankingEligible": False,
                "contributorCredit": False,
                "repository": website_slug,
                "snapshotAt": SNAPSHOT_AT,
                "count": 1,
                "items": [
                    {
                        "number": 31,
                        "kind": "issue",
                        "title": "Synthetic unlabeled Website issue",
                        "url": f"https://github.com/{website_slug}/issues/31",
                        "owners": [],
                    },
                ],
            },
        },
    }

    boards_payload = {
        "snapshotAt": SNAPSHOT_AT,
        "metric": "pr_merged",
        "rows": [
            {"actorId": "101", "rank": 1, "value": 12},
            {"actorId": "202", "rank": 2, "value": 7},
        ],
    }
    contributors_payload = {
        "snapshotAt": SNAPSHOT_AT,
        "contributors": [
            {"actorId": "101", "metrics": {"pr_merged": 12}},
            {"actorId": "202", "metrics": {"pr_merged": 7}},
        ],
    }

    return {
        "snapshotAt": SNAPSHOT_AT,
        "configuredRepositories": [dict(r) for r in DEFAULT_PILOT_REPOSITORIES],
        "privateRepositoryIds": [9999990001],
        "privateRepositories": ["Pick-Your-AI/pick-your-ai-private-ops"],
        "githubSnapshots": [android_snapshot, apple_snapshot, website_snapshot],
        "leaderboardOutputs": leaderboard_outputs,
        "publicResponses": {
            "/api/v1/repository-label-coverage": {
                "snapshotAt": SNAPSHOT_AT,
                "repositories": [
                    {
                        "repositoryId": 1422897313,
                        "repository": android_slug,
                        "isPrivate": False,
                        "visibility": "PUBLIC",
                        "coverage": leaderboard_outputs[android_slug]["open_items_area_coverage"],
                    },
                    {
                        "repositoryId": 1422897390,
                        "repository": apple_slug,
                        "isPrivate": False,
                        "visibility": "PUBLIC",
                        "coverage": leaderboard_outputs[apple_slug]["open_items_area_coverage"],
                    },
                    {
                        "repositoryId": 1422238606,
                        "repository": website_slug,
                        "isPrivate": False,
                        "visibility": "PUBLIC",
                        "coverage": leaderboard_outputs[website_slug]["open_items_area_coverage"],
                    },
                ],
            },
            "/api/v1/needs-triage": {
                "snapshotAt": SNAPSHOT_AT,
                "items": [
                    {"repositoryId": 1422897313, "repository": android_slug, "kind": "issue", "number": 11},
                    {"repositoryId": 1422897390, "repository": apple_slug, "kind": "pull_request", "number": 21},
                    {"repositoryId": 1422238606, "repository": website_slug, "kind": "issue", "number": 31},
                ],
            },
            "/api/v1/exports": {
                "snapshotAt": SNAPSHOT_AT,
                "repositoryIds": [1422897313, 1422897390, 1422238606],
            },
            "/api/v1/boards": boards_payload,
            "/api/v1/contributors": contributors_payload,
        },
        "rankingComparison": {
            "baseline": {
                "/api/v1/boards": copy.deepcopy(boards_payload),
                "/api/v1/contributors": copy.deepcopy(contributors_payload),
            },
            "withLabelCoverage": {
                "/api/v1/boards": copy.deepcopy(boards_payload),
                "/api/v1/contributors": copy.deepcopy(contributors_payload),
            },
        },
    }


class ReconcileLabelCoverageTests(unittest.TestCase):
    def test_helpers_match_epic630_label_and_actor_rules(self):
        self.assertTrue(is_area_label("area:ui"))
        self.assertTrue(is_area_label("  AREA:Backend "))
        self.assertFalse(is_area_label("area:"))
        self.assertFalse(is_area_label("bug"))
        self.assertFalse(is_area_label(None))

        self.assertEqual(
            classify_labeler_actor({"login": "pya-triage-jev[bot]", "type": "Bot"}),
            "triage_jev_bot",
        )
        self.assertEqual(
            classify_labeler_actor({"login": "pya-triage-jev", "__typename": "Bot"}),
            "triage_jev_bot",
        )
        self.assertEqual(
            classify_labeler_actor({"login": "dependabot[bot]", "type": "Bot"}),
            "other_automation",
        )
        self.assertEqual(
            classify_labeler_actor({"login": "ops-svc", "type": "User", "serviceAccount": True}),
            "other_automation",
        )
        self.assertEqual(
            classify_labeler_actor({"login": "contributor", "type": "User"}),
            "human",
        )
        self.assertEqual(classify_labeler_actor(None), "unknown")

    def test_happy_path_all_three_pilot_repos_pass(self):
        bundle = _make_pilot_bundle()
        report = reconcile_bundle(bundle)
        self.assertTrue(report["passed"])
        self.assertEqual(
            report["repositoriesChecked"],
            [
                "Pick-Your-AI/pick-your-ai-android",
                "Pick-Your-AI/pick-your-ai-apple",
                "Pick-Your-AI/pick-your-ai-website",
            ],
        )
        for key in (
            "ac1_count_and_item_parity",
            "ac2_triage_jev_attribution_isolation",
            "ac3_zero_confidence_and_private_repo_leak",
            "ac4_zero_contributor_ranking_perturbation",
        ):
            self.assertTrue(report["criteria"][key]["passed"], key)
            self.assertEqual(report["criteria"][key]["violations"], [], key)

        digests = report["criteria"]["ac4_zero_contributor_ranking_perturbation"]["digests"]
        self.assertEqual(
            digests["/api/v1/boards"]["baselineSha256"],
            canonical_sha256(bundle["rankingComparison"]["baseline"]["/api/v1/boards"]),
        )
        self.assertTrue(digests["/api/v1/boards"]["identical"])
        self.assertTrue(digests["/api/v1/contributors"]["identical"])

    def test_ac1_detects_count_mismatch(self):
        bundle = _make_pilot_bundle()
        bundle["leaderboardOutputs"]["Pick-Your-AI/pick-your-ai-android"]["open_items_area_coverage"][
            "coveredIssues"
        ] = 2
        report = reconcile_bundle(bundle)
        self.assertFalse(report["passed"])
        ac1 = report["criteria"]["ac1_count_and_item_parity"]
        self.assertFalse(ac1["passed"])
        self.assertTrue(
            any(v["kind"] == "count_mismatch" and v["field"] == "coveredIssues" and v["delta"] == 1 for v in ac1["violations"]),
        )

    def test_ac1_detects_unlabeled_item_set_mismatch_with_same_count(self):
        bundle = _make_pilot_bundle()
        bundle["leaderboardOutputs"]["Pick-Your-AI/pick-your-ai-website"]["open_items_needing_triage"]["items"][0][
            "number"
        ] = 99
        report = reconcile_bundle(bundle)
        self.assertFalse(report["passed"])
        ac1 = report["criteria"]["ac1_count_and_item_parity"]
        self.assertFalse(ac1["passed"])
        self.assertTrue(
            any(
                v["kind"] == "needing_triage_item_set_mismatch"
                and v["missing"] == [["issue", 31]]
                and v["extra"] == [["issue", 99]]
                for v in ac1["violations"]
            ),
        )

    def test_ac2_detects_triage_jev_bot_misclassified_as_human(self):
        bundle = _make_pilot_bundle()
        bd = bundle["leaderboardOutputs"]["Pick-Your-AI/pick-your-ai-android"]["open_items_area_coverage"][
            "labelerBreakdown"
        ]
        bd["triageJevBot"] = 0
        bd["human"] = 2
        report = reconcile_bundle(bundle)
        self.assertFalse(report["passed"])
        ac2 = report["criteria"]["ac2_triage_jev_attribution_isolation"]
        self.assertFalse(ac2["passed"])
        self.assertTrue(any(v["kind"] == "triage_jev_attributed_to_human" for v in ac2["violations"]))
        self.assertEqual(
            ac2["repositories"]["Pick-Your-AI/pick-your-ai-android"]["triageJevAttributedToHuman"],
            1,
        )

    def test_ac3_detects_camelcase_triage_confidence_and_threshold_leaks(self):
        for leaked_key in ("triageConfidence", "modelScore", "model_score", "rawThreshold", "classifierScore"):
            with self.subTest(leaked_key=leaked_key):
                bundle = _make_pilot_bundle()
                bundle["publicResponses"]["/api/v1/needs-triage"]["items"][0][leaked_key] = 0.91
                report = reconcile_bundle(bundle)
                self.assertFalse(report["passed"])
                ac3 = report["criteria"]["ac3_zero_confidence_and_private_repo_leak"]
                self.assertFalse(ac3["passed"])
                self.assertTrue(
                    any(v["kind"] == "forbidden_key" and v["key"] == leaked_key for v in ac3["violations"]),
                )

    def test_ac3_detects_private_repository_leaks(self):
        # Case 1: Leaked private repository ID in /api/v1/exports
        bundle_id = _make_pilot_bundle()
        bundle_id["publicResponses"]["/api/v1/exports"]["repositoryIds"].append(9999990001)
        report_id = reconcile_bundle(bundle_id)
        self.assertFalse(report_id["passed"])
        ac3_id = report_id["criteria"]["ac3_zero_confidence_and_private_repo_leak"]
        self.assertFalse(ac3_id["passed"])
        self.assertTrue(
            any(v["kind"] == "private_repository_id_leak" and v["repositoryId"] == 9999990001 for v in ac3_id["violations"]),
        )

        # Case 2: Non-public visibility/isPrivate marker in /api/v1/repository-label-coverage
        bundle_vis = _make_pilot_bundle()
        bundle_vis["publicResponses"]["/api/v1/repository-label-coverage"]["repositories"][0]["isPrivate"] = True
        bundle_vis["publicResponses"]["/api/v1/repository-label-coverage"]["repositories"][0]["visibility"] = "PRIVATE"
        report_vis = reconcile_bundle(bundle_vis)
        self.assertFalse(report_vis["passed"])
        ac3_vis = report_vis["criteria"]["ac3_zero_confidence_and_private_repo_leak"]
        self.assertFalse(ac3_vis["passed"])
        self.assertTrue(any(v["kind"] == "non_public_repository" for v in ac3_vis["violations"]))

    def test_ac4_detects_board_and_contributor_ranking_sha256_drift(self):
        bundle_board = _make_pilot_bundle()
        bundle_board["rankingComparison"]["withLabelCoverage"]["/api/v1/boards"]["rows"][0]["value"] = 13
        report_board = reconcile_bundle(bundle_board)
        self.assertFalse(report_board["passed"])
        ac4_board = report_board["criteria"]["ac4_zero_contributor_ranking_perturbation"]
        self.assertFalse(ac4_board["passed"])
        self.assertTrue(
            any(v["kind"] == "ranking_digest_mismatch" and v["endpoint"] == "/api/v1/boards" for v in ac4_board["violations"]),
        )

        bundle_contrib = _make_pilot_bundle()
        bundle_contrib["rankingComparison"]["withLabelCoverage"]["/api/v1/contributors"]["contributors"][1]["metrics"][
            "pr_merged"
        ] = 8
        report_contrib = reconcile_bundle(bundle_contrib)
        self.assertFalse(report_contrib["passed"])
        ac4_contrib = report_contrib["criteria"]["ac4_zero_contributor_ranking_perturbation"]
        self.assertFalse(ac4_contrib["passed"])
        self.assertTrue(
            any(
                v["kind"] == "ranking_digest_mismatch" and v["endpoint"] == "/api/v1/contributors"
                for v in ac4_contrib["violations"]
            ),
        )

    def test_cli_exit_codes_0_1_and_2_with_sanitized_stderr(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)

            # Exit 0: valid passing bundle
            ok_path = tmp / "pass.json"
            ok_path.write_text(json.dumps(_make_pilot_bundle()), encoding="utf-8")
            stdout_ok, stderr_ok = io.StringIO(), io.StringIO()
            with mock.patch("sys.stdout", stdout_ok), mock.patch("sys.stderr", stderr_ok):
                code_ok = main([str(ok_path)])
            self.assertEqual(code_ok, EXIT_PASS)
            self.assertEqual(stderr_ok.getvalue(), "")
            parsed_ok = json.loads(stdout_ok.getvalue())
            self.assertTrue(parsed_ok["passed"])

            # Exit 1: AC violation emits structured report to stdout
            fail_bundle = _make_pilot_bundle()
            fail_bundle["publicResponses"]["/api/v1/boards"]["triageConfidence"] = 0.5
            fail_path = tmp / "violation.json"
            fail_path.write_text(json.dumps(fail_bundle), encoding="utf-8")
            stdout_fail, stderr_fail = io.StringIO(), io.StringIO()
            with mock.patch("sys.stdout", stdout_fail), mock.patch("sys.stderr", stderr_fail):
                code_fail = main([str(fail_path), "--compact"])
            self.assertEqual(code_fail, EXIT_VIOLATION)
            self.assertEqual(stderr_fail.getvalue(), "")
            parsed_fail = json.loads(stdout_fail.getvalue())
            self.assertFalse(parsed_fail["passed"])
            self.assertFalse(parsed_fail["criteria"]["ac3_zero_confidence_and_private_repo_leak"]["passed"])

            # Exit 2: malformed JSON never reflects secret raw content on stderr
            bad_path = tmp / "malformed.json"
            bad_path.write_text('{"secret_token_should_not_echo": ', encoding="utf-8")
            stdout_bad, stderr_bad = io.StringIO(), io.StringIO()
            with mock.patch("sys.stdout", stdout_bad), mock.patch("sys.stderr", stderr_bad):
                code_bad = main([str(bad_path)])
            self.assertEqual(code_bad, EXIT_INVALID_INPUT)
            self.assertEqual(stdout_bad.getvalue(), "")
            self.assertIn("Reconciliation stopped:", stderr_bad.getvalue())
            self.assertNotIn("secret_token_should_not_echo", stderr_bad.getvalue())

            # Exit 2: duplicate JSON keys rejected
            dup_path = tmp / "dup.json"
            dup_path.write_text('{"snapshotAt":"2026-12-25T00:00:00Z","snapshotAt":"2026-12-25T00:00:00Z"}', encoding="utf-8")
            stdout_dup, stderr_dup = io.StringIO(), io.StringIO()
            with mock.patch("sys.stdout", stdout_dup), mock.patch("sys.stderr", stderr_dup):
                code_dup = main([str(dup_path)])
            self.assertEqual(code_dup, EXIT_INVALID_INPUT)
            self.assertEqual(stdout_dup.getvalue(), "")
            self.assertIn("Duplicate JSON object member", stderr_dup.getvalue())

            # Exit 2: NaN rejected
            nan_path = tmp / "nan.json"
            nan_path.write_text('{"snapshotAt":"2026-12-25T00:00:00Z","x":NaN}', encoding="utf-8")
            stdout_nan, stderr_nan = io.StringIO(), io.StringIO()
            with mock.patch("sys.stdout", stdout_nan), mock.patch("sys.stderr", stderr_nan):
                code_nan = main([str(nan_path)])
            self.assertEqual(code_nan, EXIT_INVALID_INPUT)
            self.assertIn("Non-finite JSON number", stderr_nan.getvalue())

            # Exit 2: unreadable / missing file
            stdout_miss, stderr_miss = io.StringIO(), io.StringIO()
            with mock.patch("sys.stdout", stdout_miss), mock.patch("sys.stderr", stderr_miss):
                code_miss = main([str(tmp / "does-not-exist.json")])
            self.assertEqual(code_miss, EXIT_INVALID_INPUT)
            self.assertIn("Unable to read UTF-8 JSON bundle file", stderr_miss.getvalue())

            # Exit 2: invalid CLI arguments
            stdout_arg, stderr_arg = io.StringIO(), io.StringIO()
            with mock.patch("sys.stdout", stdout_arg), mock.patch("sys.stderr", stderr_arg):
                code_arg = main(["--unknown-flag-secret-xyz"])
            self.assertEqual(code_arg, EXIT_INVALID_INPUT)
            self.assertEqual(stdout_arg.getvalue(), "")
            self.assertNotIn("secret-xyz", stderr_arg.getvalue())

            # Real subprocess smoke test verifying standalone executable entry point
            proc = subprocess.run(
                [sys.executable, str(ROOT / "scripts/reconcile_label_coverage.py"), str(ok_path)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, EXIT_PASS)
            self.assertTrue(json.loads(proc.stdout)["passed"])

    def test_invalid_bundle_schema_raises_input_error(self):
        with self.assertRaises(ReconciliationInputError):
            reconcile_bundle([])
        bad = _make_pilot_bundle()
        del bad["publicResponses"]["/api/v1/exports"]
        with self.assertRaises(ReconciliationInputError):
            reconcile_bundle(bad)


if __name__ == "__main__":
    unittest.main()
