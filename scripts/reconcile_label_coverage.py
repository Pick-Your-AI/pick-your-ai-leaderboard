#!/usr/bin/env python3
"""Offline 3-repo label-coverage reconciliation verifier for Epic #630.

100% Python 3 standard library; no network calls, credentials, or external packages.
Verifies all four Epic #630 acceptance criteria against a frozen audit bundle:

- AC 1 (Exact Count & Item Parity): filters GitHub audit snapshot items/events at
  the ``snapshotAt`` cutoff and verifies ``openIssues``, ``openPullRequests``,
  ``coveredIssues``, ``coveredPullRequests``, ``needingTriage.count``, and the
  exact ``(kind, number)`` set of unlabeled open items match Leaderboard outputs
  with zero delta.
- AC 2 (Triage Jev Attribution Isolation): verifies every ``area:*`` LabeledEvent
  authored by ``pya-triage-jev[bot]`` increments ``labelerBreakdown.triageJevBot``
  and zero are attributed to ``human`` (with exact parity across all four actor
  buckets).
- AC 3 (Zero Confidence / Zero Private-Repo Leak): recursively scans all public
  response payloads (``/api/v1/repository-label-coverage``, ``/api/v1/needs-triage``,
  ``/api/v1/exports``, ``/api/v1/boards``, and any additional supplied public
  endpoints) for forbidden keys matching
  ``confidence|model_?score|threshold|classifier_?score`` (case-insensitive) and
  for any non-public repository markers or private repository IDs/slugs.
- AC 4 (Zero Contributor Ranking Perturbation): compares canonical SHA-256 digests
  between ``baseline`` and ``withLabelCoverage`` ``/api/v1/boards`` and
  ``/api/v1/contributors`` payloads for bit-identical equality.

Deterministic exit codes:
- ``0``: all four acceptance criteria passed (structured JSON report on stdout)
- ``1``: one or more acceptance criteria failed (structured JSON report on stdout)
- ``2``: invalid CLI arguments, unreadable file, malformed JSON, or invalid bundle
  schema (sanitized diagnostic on stderr; never reflects raw untrusted input)
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
import math
from pathlib import Path
import re
import sys
from typing import Any

SCHEMA_VERSION = "label-coverage-reconciliation/v1"
EXIT_PASS = 0
EXIT_VIOLATION = 1
EXIT_INVALID_INPUT = 2

DEFAULT_PILOT_REPOSITORIES: tuple[dict[str, Any], ...] = (
    {"id": 1422897313, "slug": "Pick-Your-AI/pick-your-ai-android"},
    {"id": 1422897390, "slug": "Pick-Your-AI/pick-your-ai-apple"},
    {"id": 1422238606, "slug": "Pick-Your-AI/pick-your-ai-website"},
)

REQUIRED_PUBLIC_ENDPOINTS: tuple[str, ...] = (
    "/api/v1/repository-label-coverage",
    "/api/v1/needs-triage",
    "/api/v1/exports",
    "/api/v1/boards",
)

RANKING_ENDPOINTS: tuple[str, ...] = (
    "/api/v1/boards",
    "/api/v1/contributors",
)

FORBIDDEN_KEY_PATTERN = re.compile(
    r"confidence|model_?score|threshold|classifier_?score",
    re.IGNORECASE,
)

REPO_ID_KEYS = frozenset({"repositoryId", "repository_id", "repoId", "repo_id"})
REPO_SLUG_KEYS = frozenset({"repository", "repo", "slug", "nameWithOwner", "full_name"})
REPO_OBJECT_HINT_KEYS = frozenset({"repository", "slug", "nameWithOwner", "visibility", "isPrivate", "private"})
REPO_ID_LIST_KEYS = frozenset({"repositoryIds", "repository_ids", "repoIds", "repo_ids"})
VALID_ITEM_KINDS = frozenset({"issue", "pull_request"})
VALID_ITEM_STATES = frozenset({"open", "closed"})
BREAKDOWN_FIELDS = ("human", "triageJevBot", "otherAutomation", "unknown")


class ReconciliationInputError(ValueError):
    """Sanitized input or bundle schema error resulting in CLI exit code 2."""


class _StrictArgumentParser(argparse.ArgumentParser):
    """ArgumentParser that raises ReconciliationInputError without echoing raw args."""

    def error(self, message: str) -> None:  # pragma: no cover - exercised via main()
        raise ReconciliationInputError("Invalid CLI arguments")


def _is_nonneg_int(value: Any) -> bool:
    return type(value) is int and value >= 0


def _is_pos_int(value: Any) -> bool:
    return type(value) is int and value > 0


def _unique_json_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ReconciliationInputError("Duplicate JSON object member in bundle input")
        result[key] = value
    return result


def _reject_nonfinite_constant(_token: str) -> Any:
    raise ReconciliationInputError("Non-finite JSON number in bundle input")


def _finite_json_float(token: str) -> float:
    value = float(token)
    if not math.isfinite(value):
        raise ReconciliationInputError("Non-finite JSON number in bundle input")
    return value


def load_strict_json(path: Path) -> Any:
    """Read and parse UTF-8 JSON strictly, failing closed on duplicates or non-finite numbers."""
    try:
        raw = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        raise ReconciliationInputError("Unable to read UTF-8 JSON bundle file") from exc
    try:
        return json.loads(
            raw,
            object_pairs_hook=_unique_json_object,
            parse_constant=_reject_nonfinite_constant,
            parse_float=_finite_json_float,
        )
    except ReconciliationInputError:
        raise
    except (ValueError, RecursionError) as exc:
        raise ReconciliationInputError("Malformed JSON in bundle file") from exc


def parse_iso_timestamp(value: Any, field_name: str) -> datetime:
    """Parse an explicit timezone-aware ISO 8601 / RFC 3339 timestamp normalized to UTC."""
    if not isinstance(value, str) or not value.strip():
        raise ReconciliationInputError(f"Invalid ISO-8601 timestamp for {field_name}")
    text = value.strip()
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError as exc:
        raise ReconciliationInputError(f"Invalid ISO-8601 timestamp for {field_name}") from exc
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        raise ReconciliationInputError(f"Timestamp must include explicit UTC/offset timezone for {field_name}")
    return parsed.astimezone(timezone.utc)


def canonical_sha256(value: Any) -> str:
    """Return canonical SHA-256 digest of a JSON-serializable payload."""
    encoded = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode(
        "utf-8",
    )
    return hashlib.sha256(encoded).hexdigest()


def is_area_label(label: Any) -> bool:
    """Match ``area:<non-empty>`` case-insensitively, matching #635 ``isAreaLabel``."""
    if not isinstance(label, str):
        return False
    trimmed = label.strip().lower()
    return trimmed.startswith("area:") and len(trimmed) > len("area:")


def is_triage_jev_actor(actor: Any) -> bool:
    """Return True iff the actor represents Triage Jev (``pya-triage-jev[bot]``)."""
    if not isinstance(actor, dict):
        return False
    login = actor.get("login")
    if not isinstance(login, str) or not login.strip():
        return False
    normalized_login = login.strip().lower()
    if normalized_login == "pya-triage-jev[bot]":
        return True
    raw_type = actor.get("type") if actor.get("type") is not None else actor.get("__typename")
    actor_type = raw_type.strip().lower() if isinstance(raw_type, str) else ""
    return normalized_login == "pya-triage-jev" and actor_type in ("bot", "github_app")


def classify_labeler_actor(actor: Any) -> str:
    """Classify a LabeledEvent actor into human / triage_jev_bot / other_automation / unknown."""
    if not isinstance(actor, dict):
        return "unknown"
    login = actor.get("login")
    if not isinstance(login, str) or not login.strip():
        return "unknown"
    normalized_login = login.strip().lower()
    raw_type = actor.get("type") if actor.get("type") is not None else actor.get("__typename")
    actor_type = raw_type.strip().lower() if isinstance(raw_type, str) else ""

    if is_triage_jev_actor(actor):
        return "triage_jev_bot"
    if (
        actor_type in ("bot", "github_app")
        or normalized_login.endswith("[bot]")
        or actor.get("serviceAccount") is True
    ):
        return "other_automation"
    if actor_type == "user":
        return "human"
    return "unknown"


def _parse_configured_repositories(bundle: dict[str, Any]) -> list[dict[str, Any]]:
    raw = bundle.get("configuredRepositories")
    if raw is None:
        return [dict(repo) for repo in DEFAULT_PILOT_REPOSITORIES]
    if not isinstance(raw, list) or not raw:
        raise ReconciliationInputError("configuredRepositories must be a non-empty list")
    parsed: list[dict[str, Any]] = []
    seen_ids: set[int] = set()
    seen_slugs: set[str] = set()
    for entry in raw:
        if not isinstance(entry, dict):
            raise ReconciliationInputError("configuredRepositories entries must be objects")
        repo_id = entry.get("id")
        slug = entry.get("slug")
        if not _is_pos_int(repo_id) or not isinstance(slug, str) or not slug.strip():
            raise ReconciliationInputError("configuredRepositories entries require positive int id and non-empty slug")
        slug_clean = slug.strip()
        slug_lower = slug_clean.lower()
        if repo_id in seen_ids or slug_lower in seen_slugs:
            raise ReconciliationInputError("Duplicate repository id or slug in configuredRepositories")
        seen_ids.add(repo_id)
        seen_slugs.add(slug_lower)
        parsed.append({"id": repo_id, "slug": slug_clean})
    return parsed


def _parse_private_repository_filters(
    bundle: dict[str, Any],
    github_snapshots: list[dict[str, Any]],
) -> tuple[set[int], set[str]]:
    private_ids: set[int] = set()
    private_slugs: set[str] = set()

    raw_ids = bundle.get("privateRepositoryIds", [])
    if not isinstance(raw_ids, list):
        raise ReconciliationInputError("privateRepositoryIds must be a list of positive integers")
    for item in raw_ids:
        if not _is_pos_int(item):
            raise ReconciliationInputError("privateRepositoryIds must contain positive integers")
        private_ids.add(item)

    raw_slugs = bundle.get("privateRepositories", [])
    if not isinstance(raw_slugs, list):
        raise ReconciliationInputError("privateRepositories must be a list of repository slugs")
    for item in raw_slugs:
        if not isinstance(item, str) or not item.strip():
            raise ReconciliationInputError("privateRepositories must contain non-empty strings")
        private_slugs.add(item.strip().lower())

    for snap in github_snapshots:
        is_private = snap.get("isPrivate")
        visibility = snap.get("visibility")
        is_public = is_private is False and isinstance(visibility, str) and visibility.strip().upper() == "PUBLIC"
        if not is_public:
            repo_id = snap.get("repositoryId")
            if _is_pos_int(repo_id):
                private_ids.add(repo_id)
            slug = snap.get("repository")
            if isinstance(slug, str) and slug.strip():
                private_slugs.add(slug.strip().lower())

    return private_ids, private_slugs


def _evaluate_github_snapshot(
    snapshot: dict[str, Any],
    default_snapshot_at: str,
) -> dict[str, Any]:
    snap_at_str = snapshot.get("snapshotAt", default_snapshot_at)
    cutoff_dt = parse_iso_timestamp(snap_at_str, "githubSnapshot.snapshotAt")

    items = snapshot.get("items")
    if not isinstance(items, list):
        raise ReconciliationInputError("githubSnapshot.items must be a list")

    open_issues = 0
    open_prs = 0
    covered_issues = 0
    covered_prs = 0
    unlabeled_items: set[tuple[str, int]] = set()
    breakdown = {"human": 0, "triageJevBot": 0, "otherAutomation": 0, "unknown": 0}
    triage_jev_events = 0
    triage_jev_human_misclassifications = 0
    seen_item_keys: set[tuple[str, int]] = set()

    for item in items:
        if not isinstance(item, dict):
            raise ReconciliationInputError("githubSnapshot item must be an object")
        kind = item.get("kind")
        number = item.get("number")
        state = item.get("state")
        if kind not in VALID_ITEM_KINDS:
            raise ReconciliationInputError("githubSnapshot item has unsupported kind")
        if not _is_pos_int(number):
            raise ReconciliationInputError("githubSnapshot item number must be a positive integer")
        if state not in VALID_ITEM_STATES:
            raise ReconciliationInputError("githubSnapshot item has unsupported state")

        item_key = (kind, number)
        if item_key in seen_item_keys:
            raise ReconciliationInputError("Duplicate (kind, number) item in githubSnapshot")
        seen_item_keys.add(item_key)

        if item.get("createdAt") is not None:
            if parse_iso_timestamp(item["createdAt"], "item.createdAt") > cutoff_dt:
                continue

        if state != "open":
            continue

        labels = item.get("labels", [])
        if not isinstance(labels, list) or not all(isinstance(lbl, str) for lbl in labels):
            raise ReconciliationInputError("githubSnapshot item.labels must be a list of strings")

        if kind == "issue":
            open_issues += 1
        else:
            open_prs += 1

        if any(is_area_label(lbl) for lbl in labels):
            if kind == "issue":
                covered_issues += 1
            else:
                covered_prs += 1

            raw_events = item.get("areaLabelEvents", [])
            if not isinstance(raw_events, list):
                raise ReconciliationInputError("githubSnapshot item.areaLabelEvents must be a list")
            for event in raw_events:
                if not isinstance(event, dict):
                    raise ReconciliationInputError("githubSnapshot areaLabelEvent must be an object")
                ev_time = event.get("createdAt") if event.get("createdAt") is not None else event.get("occurredAt")
                if ev_time is not None and parse_iso_timestamp(ev_time, "areaLabelEvent.createdAt") > cutoff_dt:
                    continue
                if not is_area_label(event.get("label")):
                    continue
                actor = event.get("actor")
                actor_kind = classify_labeler_actor(actor)
                if is_triage_jev_actor(actor):
                    triage_jev_events += 1
                    if actor_kind == "human":  # Defensive invariant guard
                        triage_jev_human_misclassifications += 1
                if actor_kind == "human":
                    breakdown["human"] += 1
                elif actor_kind == "triage_jev_bot":
                    breakdown["triageJevBot"] += 1
                elif actor_kind == "other_automation":
                    breakdown["otherAutomation"] += 1
                else:
                    breakdown["unknown"] += 1
        else:
            unlabeled_items.add(item_key)

    return {
        "snapshotAt": snap_at_str,
        "openItems": open_issues + open_prs,
        "openIssues": open_issues,
        "openPullRequests": open_prs,
        "coveredItems": covered_issues + covered_prs,
        "coveredIssues": covered_issues,
        "coveredPullRequests": covered_prs,
        "needingTriageCount": len(unlabeled_items),
        "needingTriageItems": sorted(unlabeled_items),
        "labelerBreakdown": breakdown,
        "triageJevEvents": triage_jev_events,
        "triageJevHumanMisclassifications": triage_jev_human_misclassifications,
    }


def _scan_public_payload(
    value: Any,
    path: str,
    private_ids: set[int],
    private_slugs: set[str],
    violations: list[dict[str, Any]],
) -> None:
    if isinstance(value, list):
        for idx, entry in enumerate(value):
            _scan_public_payload(entry, f"{path}[{idx}]", private_ids, private_slugs, violations)
        return
    if not isinstance(value, dict):
        return

    is_repo_shaped = any(hint in value for hint in REPO_OBJECT_HINT_KEYS)

    for key, nested in value.items():
        child_path = f"{path}.{key}"

        if FORBIDDEN_KEY_PATTERN.search(key):
            violations.append(
                {
                    "kind": "forbidden_key",
                    "path": child_path,
                    "key": key,
                },
            )

        if key == "isPrivate" and nested is not False:
            violations.append(
                {
                    "kind": "non_public_repository",
                    "path": child_path,
                    "reason": "isPrivate is not False",
                },
            )
        elif key == "private" and nested is True:
            violations.append(
                {
                    "kind": "non_public_repository",
                    "path": child_path,
                    "reason": "private is True",
                },
            )
        elif key == "visibility":
            if not isinstance(nested, str) or nested.strip().upper() != "PUBLIC":
                violations.append(
                    {
                        "kind": "non_public_repository",
                        "path": child_path,
                        "reason": "visibility is not PUBLIC",
                    },
                )

        if key in REPO_ID_KEYS or (key == "id" and is_repo_shaped):
            candidate_id: int | None = None
            if _is_pos_int(nested):
                candidate_id = nested
            elif isinstance(nested, str) and nested.strip().isdigit():
                candidate_id = int(nested.strip())
            if candidate_id is not None and candidate_id in private_ids:
                violations.append(
                    {
                        "kind": "private_repository_id_leak",
                        "path": child_path,
                        "repositoryId": candidate_id,
                    },
                )

        if key in REPO_ID_LIST_KEYS and isinstance(nested, list):
            for idx, entry in enumerate(nested):
                candidate_id = None
                if _is_pos_int(entry):
                    candidate_id = entry
                elif isinstance(entry, str) and entry.strip().isdigit():
                    candidate_id = int(entry.strip())
                if candidate_id is not None and candidate_id in private_ids:
                    violations.append(
                        {
                            "kind": "private_repository_id_leak",
                            "path": f"{child_path}[{idx}]",
                            "repositoryId": candidate_id,
                        },
                    )

        if key in REPO_SLUG_KEYS and isinstance(nested, str):
            if nested.strip().lower() in private_slugs:
                violations.append(
                    {
                        "kind": "private_repository_slug_leak",
                        "path": child_path,
                        "repository": nested.strip(),
                    },
                )

        _scan_public_payload(nested, child_path, private_ids, private_slugs, violations)


def reconcile_bundle(bundle: Any) -> dict[str, Any]:
    """Run all 4 Epic #630 acceptance checks on a loaded offline audit bundle."""
    if not isinstance(bundle, dict):
        raise ReconciliationInputError("Reconciliation bundle root must be a JSON object")

    snapshot_at = bundle.get("snapshotAt")
    parse_iso_timestamp(snapshot_at, "snapshotAt")

    configured_repos = _parse_configured_repositories(bundle)

    github_snapshots = bundle.get("githubSnapshots")
    if not isinstance(github_snapshots, list):
        raise ReconciliationInputError("githubSnapshots must be a list")
    for snap in github_snapshots:
        if not isinstance(snap, dict):
            raise ReconciliationInputError("githubSnapshots entries must be objects")

    leaderboard_outputs = bundle.get("leaderboardOutputs")
    if not isinstance(leaderboard_outputs, dict):
        raise ReconciliationInputError("leaderboardOutputs must be an object keyed by repository slug")

    public_responses = bundle.get("publicResponses")
    if not isinstance(public_responses, dict):
        raise ReconciliationInputError("publicResponses must be an object keyed by API endpoint path")
    for endpoint in REQUIRED_PUBLIC_ENDPOINTS:
        if endpoint not in public_responses:
            raise ReconciliationInputError(f"publicResponses missing required endpoint {endpoint}")

    ranking_comparison = bundle.get("rankingComparison")
    if not isinstance(ranking_comparison, dict):
        raise ReconciliationInputError("rankingComparison must be an object")
    baseline = ranking_comparison.get("baseline")
    with_coverage = ranking_comparison.get("withLabelCoverage")
    if not isinstance(baseline, dict) or not isinstance(with_coverage, dict):
        raise ReconciliationInputError("rankingComparison requires baseline and withLabelCoverage objects")
    for endpoint in RANKING_ENDPOINTS:
        if endpoint not in baseline or endpoint not in with_coverage:
            raise ReconciliationInputError(f"rankingComparison missing required endpoint {endpoint}")

    private_ids, private_slugs = _parse_private_repository_filters(bundle, github_snapshots)

    snapshots_by_slug: dict[str, dict[str, Any]] = {}
    for snap in github_snapshots:
        slug = snap.get("repository")
        if not isinstance(slug, str) or not slug.strip():
            raise ReconciliationInputError("githubSnapshot requires non-empty repository slug")
        key = slug.strip().lower()
        if key in snapshots_by_slug:
            raise ReconciliationInputError("Duplicate repository in githubSnapshots")
        snapshots_by_slug[key] = snap

    lb_by_slug_lower: dict[str, tuple[str, Any]] = {}
    for slug_key, payload in leaderboard_outputs.items():
        if not isinstance(slug_key, str) or not slug_key.strip():
            raise ReconciliationInputError("leaderboardOutputs keys must be non-empty repository slugs")
        lowered = slug_key.strip().lower()
        if lowered in lb_by_slug_lower:
            raise ReconciliationInputError("Duplicate case-insensitive repository key in leaderboardOutputs")
        lb_by_slug_lower[lowered] = (slug_key, payload)

    ac1_violations: list[dict[str, Any]] = []
    ac1_repos: dict[str, Any] = {}
    ac2_violations: list[dict[str, Any]] = []
    ac2_repos: dict[str, Any] = {}
    ac3_violations: list[dict[str, Any]] = []

    for repo_cfg in configured_repos:
        repo_id = repo_cfg["id"]
        repo_slug = repo_cfg["slug"]
        slug_lower = repo_slug.lower()

        snap = snapshots_by_slug.get(slug_lower)
        if snap is None:
            ac1_violations.append({"repository": repo_slug, "kind": "missing_github_snapshot"})
            ac2_violations.append({"repository": repo_slug, "kind": "missing_github_snapshot"})
            continue

        snap_repo_id = snap.get("repositoryId")
        if snap_repo_id != repo_id:
            ac1_violations.append(
                {
                    "repository": repo_slug,
                    "kind": "repository_id_mismatch",
                    "expected": repo_id,
                    "actual": snap_repo_id,
                },
            )

        if snap.get("isPrivate") is not False or (
            not isinstance(snap.get("visibility"), str) or snap["visibility"].strip().upper() != "PUBLIC"
        ):
            ac3_violations.append(
                {
                    "kind": "non_public_configured_repository",
                    "repository": repo_slug,
                    "repositoryId": repo_id,
                },
            )

        expected = _evaluate_github_snapshot(snap, snapshot_at)

        lb_entry = lb_by_slug_lower.get(slug_lower)
        if lb_entry is None or not isinstance(lb_entry[1], dict):
            ac1_violations.append({"repository": repo_slug, "kind": "missing_leaderboard_output"})
            ac2_violations.append({"repository": repo_slug, "kind": "missing_leaderboard_output"})
            continue

        lb_output = lb_entry[1]
        cov = lb_output.get("open_items_area_coverage")
        triage = lb_output.get("open_items_needing_triage")
        if not isinstance(cov, dict) or not isinstance(triage, dict):
            ac1_violations.append({"repository": repo_slug, "kind": "malformed_leaderboard_output"})
            ac2_violations.append({"repository": repo_slug, "kind": "malformed_leaderboard_output"})
            continue

        # AC 1: non-ranking / non-credit flags & snapshot timestamp alignment
        for metric_key, section in (
            ("open_items_area_coverage", cov),
            ("open_items_needing_triage", triage),
        ):
            if section.get("rankingEligible") is not False or section.get("contributorCredit") is not False:
                ac1_violations.append(
                    {
                        "repository": repo_slug,
                        "kind": "non_ranking_invariant_violation",
                        "section": metric_key,
                    },
                )
            if section.get("snapshotAt") != expected["snapshotAt"]:
                ac1_violations.append(
                    {
                        "repository": repo_slug,
                        "kind": "snapshot_timestamp_mismatch",
                        "section": metric_key,
                        "expected": expected["snapshotAt"],
                        "actual": section.get("snapshotAt"),
                    },
                )

        # AC 1: exact count parity (delta == 0)
        count_checks = (
            ("openIssues", expected["openIssues"], cov.get("openIssues")),
            ("openPullRequests", expected["openPullRequests"], cov.get("openPullRequests")),
            ("coveredIssues", expected["coveredIssues"], cov.get("coveredIssues")),
            ("coveredPullRequests", expected["coveredPullRequests"], cov.get("coveredPullRequests")),
            ("needingTriage.count", expected["needingTriageCount"], triage.get("count")),
        )
        for field_name, exp_val, act_val in count_checks:
            if not _is_nonneg_int(act_val) or act_val != exp_val:
                ac1_violations.append(
                    {
                        "repository": repo_slug,
                        "kind": "count_mismatch",
                        "field": field_name,
                        "expected": exp_val,
                        "actual": act_val,
                        "delta": (act_val - exp_val) if _is_nonneg_int(act_val) else None,
                    },
                )
        for optional_total, exp_val in (
            ("openItems", expected["openItems"]),
            ("coveredItems", expected["coveredItems"]),
        ):
            if optional_total in cov:
                act_val = cov[optional_total]
                if not _is_nonneg_int(act_val) or act_val != exp_val:
                    ac1_violations.append(
                        {
                            "repository": repo_slug,
                            "kind": "count_mismatch",
                            "field": optional_total,
                            "expected": exp_val,
                            "actual": act_val,
                            "delta": (act_val - exp_val) if _is_nonneg_int(act_val) else None,
                        },
                    )

        # AC 1: exact (kind, number) unlabeled item set parity
        raw_triage_items = triage.get("items")
        actual_triage_pairs: list[tuple[str, int]] = []
        triage_items_valid = isinstance(raw_triage_items, list)
        if triage_items_valid:
            seen_actual: set[tuple[str, int]] = set()
            for entry in raw_triage_items:
                if (
                    not isinstance(entry, dict)
                    or entry.get("kind") not in VALID_ITEM_KINDS
                    or not _is_pos_int(entry.get("number"))
                ):
                    triage_items_valid = False
                    break
                pair = (entry["kind"], entry["number"])
                if pair in seen_actual:
                    ac1_violations.append(
                        {
                            "repository": repo_slug,
                            "kind": "duplicate_needing_triage_item",
                            "item": list(pair),
                        },
                    )
                seen_actual.add(pair)
                actual_triage_pairs.append(pair)
        if not triage_items_valid:
            ac1_violations.append({"repository": repo_slug, "kind": "malformed_needing_triage_items"})
        else:
            expected_set = set(expected["needingTriageItems"])
            actual_set = set(actual_triage_pairs)
            if actual_set != expected_set:
                ac1_violations.append(
                    {
                        "repository": repo_slug,
                        "kind": "needing_triage_item_set_mismatch",
                        "missing": [list(p) for p in sorted(expected_set - actual_set)],
                        "extra": [list(p) for p in sorted(actual_set - expected_set)],
                    },
                )

        ac1_repos[repo_slug] = {
            "repositoryId": repo_id,
            "openIssues": expected["openIssues"],
            "openPullRequests": expected["openPullRequests"],
            "coveredIssues": expected["coveredIssues"],
            "coveredPullRequests": expected["coveredPullRequests"],
            "needingTriageCount": expected["needingTriageCount"],
        }

        # AC 2: Triage Jev attribution isolation & exact 4-bucket labeler breakdown
        actual_breakdown = cov.get("labelerBreakdown")
        if not isinstance(actual_breakdown, dict):
            ac2_violations.append({"repository": repo_slug, "kind": "missing_labeler_breakdown"})
        else:
            exp_bd = expected["labelerBreakdown"]
            for bucket in BREAKDOWN_FIELDS:
                act_count = actual_breakdown.get(bucket)
                exp_count = exp_bd[bucket]
                if not _is_nonneg_int(act_count) or act_count != exp_count:
                    ac2_violations.append(
                        {
                            "repository": repo_slug,
                            "kind": "labeler_breakdown_mismatch",
                            "bucket": bucket,
                            "expected": exp_count,
                            "actual": act_count,
                            "delta": (act_count - exp_count) if _is_nonneg_int(act_count) else None,
                        },
                    )
            if (
                _is_nonneg_int(actual_breakdown.get("triageJevBot"))
                and _is_nonneg_int(actual_breakdown.get("human"))
                and actual_breakdown["triageJevBot"] < exp_bd["triageJevBot"]
                and actual_breakdown["human"] > exp_bd["human"]
            ):
                ac2_violations.append(
                    {
                        "repository": repo_slug,
                        "kind": "triage_jev_attributed_to_human",
                        "expectedTriageJevBot": exp_bd["triageJevBot"],
                        "actualTriageJevBot": actual_breakdown["triageJevBot"],
                        "expectedHuman": exp_bd["human"],
                        "actualHuman": actual_breakdown["human"],
                    },
                )
            ac2_repos[repo_slug] = {
                "expectedLabelerBreakdown": exp_bd,
                "triageJevEvents": expected["triageJevEvents"],
                "triageJevAttributedToHuman": 0
                if (
                    actual_breakdown.get("triageJevBot") == exp_bd["triageJevBot"]
                    and actual_breakdown.get("human") == exp_bd["human"]
                )
                else max(0, exp_bd["triageJevBot"] - (actual_breakdown.get("triageJevBot") or 0)),
            }

    # AC 3: Recursive scan of all public API responses and Leaderboard outputs
    scanned_endpoints = sorted(public_responses.keys())
    for endpoint in scanned_endpoints:
        _scan_public_payload(
            public_responses[endpoint],
            f"publicResponses[{endpoint!r}]",
            private_ids,
            private_slugs,
            ac3_violations,
        )
    for slug_key in sorted(leaderboard_outputs.keys()):
        if slug_key.strip().lower() in private_slugs:
            ac3_violations.append(
                {
                    "kind": "private_repository_slug_leak",
                    "path": f"leaderboardOutputs[{slug_key!r}]",
                    "repository": slug_key.strip(),
                },
            )
        _scan_public_payload(
            leaderboard_outputs[slug_key],
            f"leaderboardOutputs[{slug_key!r}]",
            private_ids,
            private_slugs,
            ac3_violations,
        )

    # AC 4: Bit-identical SHA-256 comparison of contributor rankings (/api/v1/boards & /api/v1/contributors)
    ac4_violations: list[dict[str, Any]] = []
    ac4_digests: dict[str, dict[str, Any]] = {}
    all_ranking_keys = sorted(set(baseline.keys()) | set(with_coverage.keys()))
    for endpoint in all_ranking_keys:
        if endpoint not in baseline or endpoint not in with_coverage:
            ac4_violations.append(
                {
                    "kind": "ranking_endpoint_presence_mismatch",
                    "endpoint": endpoint,
                    "inBaseline": endpoint in baseline,
                    "inWithLabelCoverage": endpoint in with_coverage,
                },
            )
            continue
        base_sha = canonical_sha256(baseline[endpoint])
        cov_sha = canonical_sha256(with_coverage[endpoint])
        matched = base_sha == cov_sha
        ac4_digests[endpoint] = {
            "baselineSha256": base_sha,
            "withLabelCoverageSha256": cov_sha,
            "identical": matched,
        }
        if not matched:
            ac4_violations.append(
                {
                    "kind": "ranking_digest_mismatch",
                    "endpoint": endpoint,
                    "baselineSha256": base_sha,
                    "withLabelCoverageSha256": cov_sha,
                },
            )

    criteria = {
        "ac1_count_and_item_parity": {
            "passed": len(ac1_violations) == 0,
            "violations": ac1_violations,
            "repositories": ac1_repos,
        },
        "ac2_triage_jev_attribution_isolation": {
            "passed": len(ac2_violations) == 0,
            "violations": ac2_violations,
            "repositories": ac2_repos,
        },
        "ac3_zero_confidence_and_private_repo_leak": {
            "passed": len(ac3_violations) == 0,
            "violations": ac3_violations,
            "endpointsScanned": scanned_endpoints,
        },
        "ac4_zero_contributor_ranking_perturbation": {
            "passed": len(ac4_violations) == 0,
            "violations": ac4_violations,
            "digests": ac4_digests,
        },
    }

    all_passed = all(section["passed"] for section in criteria.values())
    return {
        "schemaVersion": SCHEMA_VERSION,
        "passed": all_passed,
        "snapshotAt": snapshot_at,
        "repositoriesChecked": [repo["slug"] for repo in configured_repos],
        "criteria": criteria,
    }


def main(argv: list[str] | None = None) -> int:
    """Offline CLI entry point returning exit code 0 (pass), 1 (AC violation), or 2 (invalid input)."""
    parser = _StrictArgumentParser(
        prog="reconcile_label_coverage.py",
        description="Offline Epic #630 label-coverage reconciliation verifier (no network).",
    )
    parser.add_argument("bundle", type=Path, help="Path to frozen offline reconciliation JSON bundle")
    parser.add_argument("--compact", action="store_true", help="Emit compact single-line JSON report")

    try:
        args = parser.parse_args(argv)
        data = load_strict_json(args.bundle)
        report = reconcile_bundle(data)
    except SystemExit as exc:
        code = exc.code if isinstance(exc.code, int) else EXIT_INVALID_INPUT
        if code == 0:
            return EXIT_PASS
        sys.stderr.write("Reconciliation stopped: Invalid CLI arguments\n")
        return EXIT_INVALID_INPUT
    except ReconciliationInputError as exc:
        sys.stderr.write(f"Reconciliation stopped: {exc}\n")
        return EXIT_INVALID_INPUT

    if args.compact:
        sys.stdout.write(json.dumps(report, sort_keys=True, separators=(",", ":")) + "\n")
    else:
        sys.stdout.write(json.dumps(report, indent=2, sort_keys=True) + "\n")
    return EXIT_PASS if report["passed"] else EXIT_VIOLATION


if __name__ == "__main__":
    raise SystemExit(main())
