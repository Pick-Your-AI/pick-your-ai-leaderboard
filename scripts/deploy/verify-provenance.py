#!/usr/bin/env python3
"""Verify a downloaded prepare-site build artifact against its build-provenance.json."""

from __future__ import annotations

import argparse
import hashlib
from html.parser import HTMLParser
import json
from pathlib import Path
import re
import stat
import sys
from urllib.parse import urlparse

HEX40 = re.compile(r"^[0-9a-f]{40}$")
POS_INT = re.compile(r"^[1-9][0-9]*$")
ASSET_REF = re.compile(r"""/assets/[^"' >)]+""")
REQUIRED_FILES = ("index.html", ".htaccess", "version.json", "program-directory.json")
EXPECTED_CSP_HEADER = 'Header always set Content-Security-Policy "frame-ancestors \'none\'"'
EXPECTED_BACKEND_404_RULE = "RewriteRule ^(api|controls|webhooks)(/|$) - [NC,R=404,L]"
REQUIRED_META_CSP_DIRECTIVES = {
    "default-src": "'none'",
    "script-src": "'self'",
    "script-src-attr": "'none'",
    "style-src": "'self'",
    "img-src": "'none'",
    "font-src": "'self'",
    "object-src": "'none'",
    "base-uri": "'none'",
    "form-action": "'self'",
    "frame-src": "'none'",
    "worker-src": "'none'",
}


class DocumentMetaParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.csp_values: list[str] = []
        self.robots_values: list[str] = []
        self._in_head = False
        self._ignored_depth = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        lower = tag.lower()
        if lower == "head":
            self._in_head = True
            return
        if lower in ("noscript", "template"):
            self._ignored_depth += 1
            return
        if not self._in_head or self._ignored_depth > 0 or lower != "meta":
            return
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        if attr_map.get("http-equiv", "").lower() == "content-security-policy":
            self.csp_values.append(attr_map.get("content", ""))
        if attr_map.get("name", "").lower() == "robots":
            self.robots_values.append(attr_map.get("content", ""))

    def handle_endtag(self, tag: str) -> None:
        lower = tag.lower()
        if lower == "head":
            self._in_head = False
        elif lower in ("noscript", "template") and self._ignored_depth > 0:
            self._ignored_depth -= 1


def parse_csp_directives(policy: str) -> dict[str, str]:
    directives: dict[str, str] = {}
    for raw_part in policy.split(";"):
        part = raw_part.strip()
        if not part:
            continue
        tokens = part.split()
        name = tokens[0].lower()
        if name in directives:
            fail(f"duplicate directive {name!r} in embedded Content-Security-Policy meta tag")
        directives[name] = " ".join(tokens[1:])
    return directives


def expected_connect_src(api_base: str) -> str:
    if api_base.startswith("https://"):
        parsed = urlparse(api_base)
        if not parsed.hostname:
            fail(f"invalid HTTPS apiBase in version.json: {api_base!r}")
        origin = f"https://{parsed.netloc}"
        return f"'self' {origin}"
    return "'self'"


def fail(message: str) -> None:
    print(f"verify-provenance: {message}", file=sys.stderr)
    raise SystemExit(1)


def is_regular_file(path: Path) -> bool:
    try:
        mode = path.lstat().st_mode
    except OSError:
        return False
    return stat.S_ISREG(mode)


def read_utf8(path: Path, label: str) -> str:
    try:
        return path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        fail(f"unable to read {label} as UTF-8: {exc}")
    raise AssertionError("unreachable")


def verify_artifact(
    artifact_dir: Path,
    expected_repo: str,
    expected_sha: str,
    expected_prepare_run_id: str,
    expected_workflow_commit: str | None = None,
    expected_htaccess: Path | None = None,
) -> dict:
    if not HEX40.fullmatch(expected_sha):
        fail(f"expected-sha must be a 40-char lowercase hex commit, got '{expected_sha}'")
    if not POS_INT.fullmatch(expected_prepare_run_id):
        fail(f"expected-prepare-run-id must be a positive integer, got '{expected_prepare_run_id}'")
    if not expected_repo or "/" not in expected_repo:
        fail(f"expected-repo must be owner/name, got '{expected_repo}'")
    if expected_workflow_commit is not None and not HEX40.fullmatch(expected_workflow_commit):
        fail(f"expected-workflow-commit must be a 40-char lowercase hex commit, got '{expected_workflow_commit}'")
    if expected_htaccess is not None and not is_regular_file(expected_htaccess):
        fail(f"expected-htaccess is missing or not a regular file: {expected_htaccess}")

    if artifact_dir.is_symlink() or not artifact_dir.is_dir():
        fail(f"artifact directory is missing or invalid: {artifact_dir}")

    provenance_path = artifact_dir / "build-provenance.json"
    if not is_regular_file(provenance_path):
        fail("missing regular build-provenance.json")

    try:
        provenance = json.loads(read_utf8(provenance_path, "build-provenance.json"))
    except json.JSONDecodeError as exc:
        fail(f"unable to parse build-provenance.json: {exc}")

    if not isinstance(provenance, dict):
        fail("build-provenance.json must be a JSON object")
    schema_version = provenance.get("schema_version")
    if type(schema_version) is not int or schema_version != 1:
        fail(f"unsupported provenance schema_version: {schema_version!r}")
    if provenance.get("kind") != "static-build-preparation":
        fail(f"unexpected provenance kind: {provenance.get('kind')!r}")

    source = provenance.get("source")
    preparation = provenance.get("preparation")
    manifest_files = provenance.get("files")
    if not isinstance(source, dict) or not isinstance(preparation, dict) or not isinstance(manifest_files, list):
        fail("build-provenance.json missing source, preparation, or files sections")

    if source.get("repository") != expected_repo:
        fail(f"source.repository mismatch: {source.get('repository')!r} != {expected_repo!r}")
    if source.get("commit") != expected_sha:
        fail(f"source.commit mismatch: {source.get('commit')!r} != {expected_sha!r}")
    for key in ("runtime_run_id", "runtime_run_attempt"):
        val = source.get(key)
        if not isinstance(val, str) or not POS_INT.fullmatch(val):
            fail(f"invalid source.{key}: {val!r}")

    prep_run_id = preparation.get("run_id")
    if not isinstance(prep_run_id, str) or prep_run_id != expected_prepare_run_id:
        fail(f"preparation.run_id mismatch: {prep_run_id!r} != {expected_prepare_run_id!r}")
    prep_attempt = preparation.get("run_attempt")
    if not isinstance(prep_attempt, str) or not POS_INT.fullmatch(prep_attempt):
        fail(f"invalid preparation.run_attempt: {prep_attempt!r}")
    expected_workflow_ref = f"{expected_repo}/.github/workflows/prepare-site.yml@refs/heads/main"
    if preparation.get("workflow_ref") != expected_workflow_ref:
        fail(f"preparation.workflow_ref mismatch: {preparation.get('workflow_ref')!r} != {expected_workflow_ref!r}")
    workflow_commit = preparation.get("workflow_commit")
    if not isinstance(workflow_commit, str) or not HEX40.fullmatch(workflow_commit):
        fail(f"invalid preparation.workflow_commit: {workflow_commit!r}")
    if expected_workflow_commit is not None and workflow_commit != expected_workflow_commit:
        fail(f"preparation.workflow_commit mismatch: {workflow_commit!r} != {expected_workflow_commit!r}")

    public_dir = artifact_dir / "public"
    if public_dir.is_symlink() or not public_dir.is_dir():
        fail("missing regular public/ directory in artifact")

    actual_files: dict[str, Path] = {}
    for path in sorted(public_dir.rglob("*")):
        rel = path.relative_to(public_dir)
        rel_posix = rel.as_posix()
        mode = path.lstat().st_mode
        if any(part.startswith(".") for part in rel.parts) and rel_posix != ".htaccess":
            fail(f"unexpected hidden path in artifact public/: {rel_posix}")
        if stat.S_ISREG(mode):
            actual_files[rel_posix] = path
        elif not stat.S_ISDIR(mode):
            fail(f"non-regular entry in artifact public/: {rel_posix}")

    manifest_map: dict[str, dict] = {}
    for entry in manifest_files:
        if not isinstance(entry, dict):
            fail("manifest entry must be an object")
        rel_posix = entry.get("path")
        if not isinstance(rel_posix, str) or not rel_posix or rel_posix.startswith("/"):
            fail(f"invalid manifest file path: {rel_posix!r}")
        rel_parts = Path(rel_posix).parts
        if ".." in rel_parts or "." in rel_parts:
            fail(f"unsafe manifest file path: {rel_posix!r}")
        if rel_posix in manifest_map:
            fail(f"duplicate manifest entry: {rel_posix}")
        byte_len = entry.get("bytes")
        if type(byte_len) is not int or byte_len < 0:
            fail(f"invalid byte count for {rel_posix}")
        sha = entry.get("sha256")
        if not isinstance(sha, str) or not re.fullmatch(r"[0-9a-f]{64}", sha):
            fail(f"invalid sha256 for {rel_posix}")
        manifest_map[rel_posix] = entry

    actual_set = set(actual_files.keys())
    manifest_set = set(manifest_map.keys())
    if actual_set != manifest_set:
        extra = sorted(actual_set - manifest_set)
        missing = sorted(manifest_set - actual_set)
        fail(f"public/ file set does not match build-provenance.json (missing={missing}, extra={extra})")

    for rel_posix, entry in sorted(manifest_map.items()):
        data = actual_files[rel_posix].read_bytes()
        if len(data) != entry["bytes"]:
            fail(f"byte length mismatch for {rel_posix}: {len(data)} != {entry['bytes']}")
        digest = hashlib.sha256(data).hexdigest()
        if digest != entry["sha256"]:
            fail(f"sha256 mismatch for {rel_posix}: {digest} != {entry['sha256']}")

    for req in REQUIRED_FILES:
        if req not in manifest_map or manifest_map[req]["bytes"] == 0:
            fail(f"required release file missing or empty: {req}")

    js_assets = [p for p, entry in manifest_map.items() if p.startswith("assets/") and p.endswith(".js") and entry["bytes"] > 0]
    if not js_assets:
        fail("artifact public/assets/ contains no non-empty JS assets")

    index_html = read_utf8(actual_files["index.html"], "public/index.html")
    parser = DocumentMetaParser()
    parser.feed(index_html)
    if len(parser.csp_values) != 1:
        fail(
            "public/index.html must contain exactly one <head> Content-Security-Policy meta tag, "
            f"found {len(parser.csp_values)}"
        )

    asset_refs = sorted(set(ASSET_REF.findall(index_html)))
    if not asset_refs:
        fail("public/index.html references no /assets/ files")
    for ref in asset_refs:
        rel_ref = ref.split("?", 1)[0].split("#", 1)[0].lstrip("/")
        ref_parts = Path(rel_ref).parts
        if not rel_ref or ".." in ref_parts or "." in ref_parts:
            fail(f"public/index.html contains unsafe asset reference: {ref}")
        if rel_ref not in actual_files:
            fail(f"public/index.html references missing asset: {ref}")

    htaccess_lines = [
        " ".join(line.strip().split())
        for line in read_utf8(actual_files[".htaccess"], "public/.htaccess").splitlines()
        if line.strip() and not line.strip().startswith("#")
    ]
    csp_headers = [
        line
        for line in htaccess_lines
        if re.match(r"^header\s+", line, re.IGNORECASE) and "content-security-policy" in line.lower()
    ]
    if csp_headers != [EXPECTED_CSP_HEADER]:
        fail(f"public/.htaccess must contain only header-only frame-ancestors CSP, found: {csp_headers}")
    if EXPECTED_BACKEND_404_RULE not in htaccess_lines:
        fail("public/.htaccess is missing active case-insensitive backend 404 isolation rule")
    if expected_htaccess is not None:
        if actual_files[".htaccess"].read_bytes() != expected_htaccess.read_bytes():
            fail(f"public/.htaccess does not match reviewed {expected_htaccess}")

    try:
        version = json.loads(read_utf8(actual_files["version.json"], "public/version.json"))
    except json.JSONDecodeError as exc:
        fail(f"public/version.json is invalid JSON: {exc}")
    if not isinstance(version, dict):
        fail("public/version.json must be a JSON object")
    if version.get("app") != "pick-your-ai-leaderboard":
        fail(f"public/version.json unexpected app: {version.get('app')!r}")
    if version.get("commit") != expected_sha:
        fail(f"public/version.json commit mismatch: {version.get('commit')!r} != {expected_sha!r}")
    for key in ("builtAt", "version", "apiBase"):
        if not isinstance(version.get(key), str) or not version[key].strip():
            fail(f"public/version.json missing {key}")
    for key in ("controlsEnabled", "indexingAllowed"):
        if type(version.get(key)) is not bool:
            fail(f"public/version.json {key} must be a boolean")

    csp_directives = parse_csp_directives(parser.csp_values[0])
    expected_directives = {
        **REQUIRED_META_CSP_DIRECTIVES,
        "connect-src": expected_connect_src(version["apiBase"]),
    }
    if csp_directives != expected_directives:
        fail(
            "public/index.html Content-Security-Policy meta tag directives do not match expected production policy"
        )

    has_noindex = any(
        "noindex" in [token.strip().lower() for token in val.split(",")]
        for val in parser.robots_values
    )
    if version["indexingAllowed"] and has_noindex:
        fail("public/index.html contains robots noindex despite version.json indexingAllowed=true")
    if not version["indexingAllowed"] and not has_noindex:
        fail("public/index.html missing robots noindex while version.json indexingAllowed=false")

    try:
        program_dir = json.loads(read_utf8(actual_files["program-directory.json"], "public/program-directory.json"))
    except json.JSONDecodeError as exc:
        fail(f"public/program-directory.json is invalid JSON: {exc}")
    if not isinstance(program_dir, dict):
        fail("public/program-directory.json must be a JSON object")
    if program_dir.get("schemaVersion") != "program-directory/v1":
        fail(f"public/program-directory.json unexpected schemaVersion: {program_dir.get('schemaVersion')!r}")
    if not isinstance(program_dir.get("programs"), list) or not program_dir["programs"]:
        fail("public/program-directory.json has no programs")

    return {
        "files": len(actual_files),
        "commit": expected_sha,
        "prepare_run_id": expected_prepare_run_id,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifact-dir", required=True, type=Path)
    parser.add_argument("--expected-repo", required=True)
    parser.add_argument("--expected-sha", required=True)
    parser.add_argument("--expected-prepare-run-id", required=True)
    parser.add_argument("--expected-workflow-commit", default=None)
    parser.add_argument("--expected-htaccess", type=Path, default=None)
    args = parser.parse_args(argv)

    summary = verify_artifact(
        artifact_dir=args.artifact_dir,
        expected_repo=args.expected_repo,
        expected_sha=args.expected_sha,
        expected_prepare_run_id=args.expected_prepare_run_id,
        expected_workflow_commit=args.expected_workflow_commit,
        expected_htaccess=args.expected_htaccess,
    )
    print(
        f"Verified {summary['files']} release files for commit {summary['commit']} "
        f"(prepare run {summary['prepare_run_id']})"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
