"""Contract and provenance verification tests for GoDaddy static deployment."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
DEPLOY_WORKFLOW = ROOT / ".github/workflows/deploy-static.yml"
PREPARE_WORKFLOW = ROOT / ".github/workflows/prepare-site.yml"
VERIFY_PROVENANCE = ROOT / "scripts/deploy/verify-provenance.py"
SETUP_SSH = ROOT / "scripts/deploy/setup-ssh.sh"
HTACCESS = ROOT / "deploy/.htaccess"
DEPLOYMENT_DOC = ROOT / "docs/DEPLOYMENT.md"
PROGRAM_DIRECTORY = ROOT / "apps/web/public/program-directory.json"

REPO = "Pick-Your-AI/pick-your-ai-leaderboard"
SHA = "a" * 40
WORKFLOW_SHA = "b" * 40
PREPARE_RUN_ID = "987654321"


def build_valid_artifact(base: Path) -> Path:
    public = base / "public"
    (public / "assets").mkdir(parents=True)
    (public / "assets" / "index-abc12345.js").write_text("console.log('ok');\n", encoding="utf-8")
    (public / "assets" / "index-abc12345.css").write_text("body { margin: 0; }\n", encoding="utf-8")
    (public / "index.html").write_text(
        '<!doctype html>\n<html lang="en"><head>'
        '<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; script-src &#39;self&#39;; connect-src &#39;self&#39;">'
        '<script type="module" crossorigin src="/assets/index-abc12345.js"></script>'
        '<link rel="stylesheet" crossorigin href="/assets/index-abc12345.css">'
        '</head><body><div id="root"></div></body></html>\n',
        encoding="utf-8",
    )
    (public / ".htaccess").write_bytes(HTACCESS.read_bytes())
    (public / "program-directory.json").write_bytes(PROGRAM_DIRECTORY.read_bytes())
    (public / "version.json").write_text(
        json.dumps(
            {
                "app": "pick-your-ai-leaderboard",
                "commit": SHA,
                "builtAt": "2026-12-08T19:00:00.000Z",
                "version": "0.1.0",
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )

    entries = []
    for path in sorted(public.rglob("*")):
        if path.is_file():
            data = path.read_bytes()
            entries.append(
                {
                    "path": path.relative_to(public).as_posix(),
                    "bytes": len(data),
                    "sha256": hashlib.sha256(data).hexdigest(),
                }
            )
    provenance = {
        "schema_version": 1,
        "kind": "static-build-preparation",
        "source": {
            "repository": REPO,
            "commit": SHA,
            "runtime_run_id": "123456789",
            "runtime_run_attempt": "1",
        },
        "preparation": {
            "run_id": PREPARE_RUN_ID,
            "run_attempt": "1",
            "workflow_ref": f"{REPO}/.github/workflows/prepare-site.yml@refs/heads/main",
            "workflow_commit": WORKFLOW_SHA,
        },
        "files": entries,
    }
    (base / "build-provenance.json").write_text(json.dumps(provenance, indent=2) + "\n", encoding="utf-8")
    return base


def rebuild_provenance_hashes(base: Path) -> None:
    public = base / "public"
    provenance = json.loads((base / "build-provenance.json").read_text(encoding="utf-8"))
    entries = []
    for path in sorted(public.rglob("*")):
        if path.is_file():
            data = path.read_bytes()
            entries.append(
                {
                    "path": path.relative_to(public).as_posix(),
                    "bytes": len(data),
                    "sha256": hashlib.sha256(data).hexdigest(),
                }
            )
    provenance["files"] = entries
    (base / "build-provenance.json").write_text(json.dumps(provenance, indent=2) + "\n", encoding="utf-8")


def run_verify(artifact_dir: Path, repo: str = REPO, sha: str = SHA, run_id: str = PREPARE_RUN_ID):
    return subprocess.run(
        [
            sys.executable,
            str(VERIFY_PROVENANCE),
            "--artifact-dir",
            str(artifact_dir),
            "--expected-repo",
            repo,
            "--expected-sha",
            sha,
            "--expected-prepare-run-id",
            run_id,
        ],
        capture_output=True,
        text=True,
        check=False,
    )


class StaticDeployWorkflowContractTests(unittest.TestCase):
    def test_deploy_static_is_manual_only_with_pinned_actions_and_auto_restore(self):
        text = DEPLOY_WORKFLOW.read_text(encoding="utf-8")
        self.assertIn("on:\n  workflow_dispatch:", text)
        self.assertNotRegex(text, r"(?m)^\s+push:")
        self.assertNotIn("pull_request_target", text)
        self.assertNotIn("continue-on-error", text)
        self.assertIn("persist-credentials: false", text)

        actions = re.findall(r"uses:\s+([^\s]+)", text)
        self.assertGreaterEqual(len(actions), 3)
        for action in actions:
            self.assertRegex(action, r"^actions/(checkout|download-artifact)@[a-f0-9]{40}$")

        # Never interpolate step outputs directly inside bash run blocks (must pass via env:).
        self.assertNotIn('echo "- Artifact: \\`${{', text)
        self.assertNotIn('echo "- Activate: ${{', text)

        for expected in (
            "github.actor == github.triggering_actor",
            "vars.DEPLOY_DISPATCHERS",
            "leaderboard-production-static",
            "scripts/deploy/verify-provenance.py",
            "scripts/deploy/setup-ssh.sh",
            "scripts/deploy/remote-release.sh",
            "scripts/deploy/verify-live.sh",
            "--no-links",
            'restore "$SOURCE_SHA" < scripts/deploy/remote-release.sh',
            'restore "$TARGET" < scripts/deploy/remote-release.sh',
            "prune 5 < scripts/deploy/remote-release.sh",
            "rm -f ~/.ssh/pyai_leaderboard_key ~/.ssh/pyai_leaderboard_known_hosts ~/.ssh/pyai_leaderboard_config",
            "rollback-static:",
        ):
            self.assertIn(expected, text)

    def test_prepare_site_seals_htaccess_and_version_json_explicitly(self):
        text = PREPARE_WORKFLOW.read_text(encoding="utf-8")
        self.assertIn("github.event.workflow_run.path == '.github/workflows/runtime-ci.yml'", text)
        self.assertIn("npm install --global --ignore-scripts npm@12.2.0", text)
        self.assertIn('rel_posix != ".htaccess"', text)
        self.assertIn("deploy/.htaccess", text)
        self.assertIn('"version.json"', text)
        self.assertIn('"program-directory.json"', text)
        self.assertIn("scripts/deploy/verify-provenance.py", text)
        self.assertIn("include-hidden-files: true", text)
        actions = re.findall(r"uses:\s+([^\s]+)", text)
        self.assertEqual(len(actions), 3)
        for action in actions:
            self.assertRegex(action, r"^actions/(checkout|setup-node|upload-artifact)@[a-f0-9]{40}$")

    def test_deploy_shell_scripts_syntax_and_cagefs_safety(self):
        for name in ("remote-release.sh", "setup-ssh.sh", "verify-live.sh"):
            script = ROOT / "scripts/deploy" / name
            result = subprocess.run(["bash", "-n", str(script)], capture_output=True, text=True, check=False)
            self.assertEqual(result.returncode, 0, f"{name} failed bash -n: {result.stderr}")
        remote_text = (ROOT / "scripts/deploy/remote-release.sh").read_text(encoding="utf-8")
        self.assertNotRegex(remote_text, r"<\(|>\(")
        self.assertIn('DOCROOT="${PYAI_DOCROOT:-$HOME/public_html/leaderboard.pickyour.ai}"', remote_text)
        self.assertIn('RELEASES="$HOME/leaderboard-releases"', remote_text)
        self.assertIn('[[ "$DOCROOT" == "$HOME/public_html/leaderboard.pickyour.ai" ]]', remote_text)
        self.assertIn("--no-links", remote_text)

    def test_setup_ssh_rejects_directive_injection_in_inputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            for bad_env in (
                {"HOST": "107.180.118.46\nProxyCommand id", "PORT": "22", "USER_NAME": "alice"},
                {"HOST": "107.180.118.46", "PORT": "99999", "USER_NAME": "alice"},
                {"HOST": "107.180.118.46", "PORT": "22", "USER_NAME": "alice bob"},
            ):
                env = {
                    "PATH": "/usr/bin:/bin",
                    "HOME": tmp,
                    "SSH_KEY": "synthetic-key",
                    "KNOWN_HOSTS": "107.180.118.46 ssh-ed25519 AAAA",
                    **bad_env,
                }
                result = subprocess.run(["bash", str(SETUP_SSH)], env=env, capture_output=True, text=True, check=False)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("setup-ssh: invalid", result.stderr)

    def test_deployment_doc_covers_cpanel_setup_and_isolation(self):
        text = DEPLOYMENT_DOC.read_text(encoding="utf-8")
        for expected in (
            "Domains → Create A New Domain",
            "leaderboard.pickyour.ai",
            "ofufzq652wn5",
            "~/public_html/leaderboard.pickyour.ai",
            'Uncheck "Share document root"',
            "chmod 755",
            "AutoSSL",
            "~/leaderboard-releases",
            "~/public_html/pickyour.ai",
            "~/public_html/voicedemo.pickyour.ai",
            "Repository variable",
            "48 KiB",
        ):
            self.assertIn(expected, text)


class VerifyProvenanceTests(unittest.TestCase):
    def test_accepts_valid_checked_artifact(self):
        with tempfile.TemporaryDirectory() as tmp:
            artifact = build_valid_artifact(Path(tmp))
            result = run_verify(artifact)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn(f"commit {SHA}", result.stdout)

    def test_rejects_tampered_file_hash(self):
        with tempfile.TemporaryDirectory() as tmp:
            artifact = build_valid_artifact(Path(tmp))
            (artifact / "public" / "assets" / "index-abc12345.js").write_text(
                "console.log('xx');\n", encoding="utf-8"
            )
            result = run_verify(artifact)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("sha256 mismatch", result.stderr)

    def test_rejects_extra_unlisted_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            artifact = build_valid_artifact(Path(tmp))
            (artifact / "public" / "extra.txt").write_text("unlisted\n", encoding="utf-8")
            result = run_verify(artifact)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("does not match build-provenance.json", result.stderr)

    def test_rejects_unexpected_hidden_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            artifact = build_valid_artifact(Path(tmp))
            (artifact / "public" / ".env").write_text("SECRET=1\n", encoding="utf-8")
            result = run_verify(artifact)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("unexpected hidden path", result.stderr)

    def test_rejects_symlink_in_public_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            artifact = build_valid_artifact(Path(tmp))
            (artifact / "public" / "link.txt").symlink_to(artifact / "public" / "index.html")
            result = run_verify(artifact)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("non-regular entry", result.stderr)

    def test_rejects_boolean_schema_version_or_wrong_workflow_ref(self):
        with tempfile.TemporaryDirectory() as tmp:
            artifact = build_valid_artifact(Path(tmp))
            prov_path = artifact / "build-provenance.json"
            prov = json.loads(prov_path.read_text(encoding="utf-8"))
            prov["schema_version"] = True
            prov_path.write_text(json.dumps(prov), encoding="utf-8")
            result = run_verify(artifact)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("schema_version", result.stderr)

            prov["schema_version"] = 1
            prov["preparation"]["workflow_ref"] = f"{REPO}/.github/workflows/other.yml@refs/heads/main"
            prov_path.write_text(json.dumps(prov), encoding="utf-8")
            result2 = run_verify(artifact)
            self.assertNotEqual(result2.returncode, 0)
            self.assertIn("workflow_ref", result2.stderr)

    def test_rejects_commented_or_conflicting_htaccess_csp_and_empty_meta_csp(self):
        with tempfile.TemporaryDirectory() as tmp:
            artifact = build_valid_artifact(Path(tmp))
            ht = artifact / "public" / ".htaccess"
            ht.write_text(
                ht.read_text(encoding="utf-8").replace(
                    'Header always set Content-Security-Policy "frame-ancestors \'none\'"',
                    '# Header always set Content-Security-Policy "frame-ancestors \'none\'"',
                ),
                encoding="utf-8",
            )
            rebuild_provenance_hashes(artifact)
            result = run_verify(artifact)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("header-only frame-ancestors CSP", result.stderr)

        with tempfile.TemporaryDirectory() as tmp:
            artifact = build_valid_artifact(Path(tmp))
            idx = artifact / "public" / "index.html"
            idx.write_text(
                '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="">'
                '<script src="/assets/index-abc12345.js"></script></head><body></body></html>\n',
                encoding="utf-8",
            )
            rebuild_provenance_hashes(artifact)
            result = run_verify(artifact)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Content-Security-Policy meta tag", result.stderr)

    def test_rejects_wrong_sha_repo_or_run_id(self):
        with tempfile.TemporaryDirectory() as tmp:
            artifact = build_valid_artifact(Path(tmp))
            self.assertNotEqual(run_verify(artifact, sha="c" * 40).returncode, 0)
            self.assertNotEqual(run_verify(artifact, repo="Other/repo").returncode, 0)
            self.assertNotEqual(run_verify(artifact, run_id="111").returncode, 0)


if __name__ == "__main__":
    unittest.main()
