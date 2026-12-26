"""Contract and provenance verification tests for GoDaddy static deployment."""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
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
FULL_META_CSP = (
    "default-src &#39;none&#39;; script-src &#39;self&#39;; script-src-attr &#39;none&#39;; "
    "style-src &#39;self&#39;; img-src &#39;none&#39;; font-src &#39;self&#39;; "
    "connect-src &#39;self&#39;; object-src &#39;none&#39;; base-uri &#39;none&#39;; "
    "form-action &#39;self&#39;; frame-src &#39;none&#39;; worker-src &#39;none&#39;"
)


def build_valid_artifact(base: Path) -> Path:
    public = base / "public"
    (public / "assets").mkdir(parents=True)
    (public / "assets" / "index-abc12345.js").write_text("console.log('ok');\n", encoding="utf-8")
    (public / "assets" / "index-abc12345.css").write_text("body { margin: 0; }\n", encoding="utf-8")
    (public / "index.html").write_text(
        '<!doctype html>\n<html lang="en"><head>'
        f'<meta http-equiv="Content-Security-Policy" content="{FULL_META_CSP}">'
        '<meta name="robots" content="noindex" />'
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
                "apiBase": "/api/v1",
                "controlsEnabled": True,
                "indexingAllowed": False,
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


def run_verify(
    artifact_dir: Path,
    repo: str = REPO,
    sha: str = SHA,
    run_id: str = PREPARE_RUN_ID,
    workflow_commit: str | None = WORKFLOW_SHA,
    expected_htaccess: Path | None = HTACCESS,
):
    cmd = [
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
    ]
    if workflow_commit is not None:
        cmd.extend(["--expected-workflow-commit", workflow_commit])
    if expected_htaccess is not None:
        cmd.extend(["--expected-htaccess", str(expected_htaccess)])
    return subprocess.run(cmd, capture_output=True, text=True, check=False)


class StaticDeployWorkflowContractTests(unittest.TestCase):
    def test_deploy_static_follows_checked_builds_with_pinned_actions_and_auto_restore(self):
        text = DEPLOY_WORKFLOW.read_text(encoding="utf-8")
        self.assertIn(
            "on:\n  workflow_run:\n    workflows: [Prepare checked site build]\n"
            "    types: [completed]\n    branches: [main]\n  workflow_dispatch:",
            text,
        )
        self.assertNotRegex(text, r"(?m)^\s+pull_request:")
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
            "github.event.workflow_run.conclusion == 'success'",
            "github.event.workflow_run.path == '.github/workflows/prepare-site.yml'",
            "github.event.workflow_run.head_branch == 'main'",
            "github.event.workflow_run.head_repository.full_name == github.repository",
            "needs.select-build.result == 'success'",
            "identical | behind) deploy=false",
            "vars.DEPLOY_DISPATCHERS",
            "leaderboard-production-static",
            "scripts/deploy/verify-provenance.py",
            "--expected-workflow-commit",
            "--expected-htaccess",
            "scripts/deploy/setup-ssh.sh",
            "scripts/deploy/remote-release.sh",
            "scripts/deploy/verify-live.sh",
            "--no-links",
            'restore "$SOURCE_SHA" "$phase" < scripts/deploy/remote-release.sh',
            'restore "$TARGET" "$phase" < scripts/deploy/remote-release.sh',
            "prune 5 < scripts/deploy/remote-release.sh",
            "rm -f ~/.ssh/pyai_leaderboard_key ~/.ssh/pyai_leaderboard_known_hosts ~/.ssh/pyai_leaderboard_config",
            "rollback-static:",
        ):
            self.assertIn(expected, text)

    def test_prepare_site_seals_htaccess_and_version_json_explicitly(self):
        text = PREPARE_WORKFLOW.read_text(encoding="utf-8")
        self.assertIn("github.event.workflow_run.path == '.github/workflows/runtime-ci.yml'", text)
        self.assertIn("npm install --global --ignore-scripts npm@12.2.0", text)
        self.assertIn("VITE_PUBLIC_API_BASE: /api/v1", text)
        self.assertIn("VITE_PUBLIC_CONTROLS_BASE: /controls", text)
        self.assertIn("VITE_UI_MODE: api", text)
        self.assertIn('VITE_ALLOW_INDEXING: "0"', text)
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

    def test_setup_ssh_host_block_retries_connection_attempts(self):
        # Every ssh/rsync step must retry a failed TCP connection, because the
        # deploy commands are not wrapped in a retry loop (activate is not repeatable).
        text = SETUP_SSH.read_text(encoding="utf-8")
        block = re.search(r"(?ms)^Host pyai-leaderboard\n(?P<body>(?:  .*\n)+)", text)
        self.assertIsNotNone(block)
        self.assertIn("ConnectionAttempts 3", block.group("body"))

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
                '<meta name="robots" content="noindex" />'
                '<script src="/assets/index-abc12345.js"></script></head><body></body></html>\n',
                encoding="utf-8",
            )
            rebuild_provenance_hashes(artifact)
            result = run_verify(artifact)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Content-Security-Policy meta tag", result.stderr)

        # Weakened CSP (extra script-src or extra connect-src origin) and <noscript>-nested CSP must fail.
        with tempfile.TemporaryDirectory() as tmp:
            artifact = build_valid_artifact(Path(tmp))
            idx = artifact / "public" / "index.html"
            idx.write_text(
                idx.read_text(encoding="utf-8").replace(
                    "connect-src &#39;self&#39;",
                    "connect-src &#39;self&#39; https://evil.example",
                ),
                encoding="utf-8",
            )
            rebuild_provenance_hashes(artifact)
            weak_res = run_verify(artifact)
            self.assertNotEqual(weak_res.returncode, 0)
            self.assertIn("Content-Security-Policy meta tag", weak_res.stderr)

        with tempfile.TemporaryDirectory() as tmp:
            artifact = build_valid_artifact(Path(tmp))
            idx = artifact / "public" / "index.html"
            idx.write_text(
                f'<!doctype html><html><head><noscript><meta http-equiv="Content-Security-Policy" content="{FULL_META_CSP}"></noscript>'
                '<meta name="robots" content="noindex" />'
                '<script src="/assets/index-abc12345.js"></script></head><body></body></html>\n',
                encoding="utf-8",
            )
            rebuild_provenance_hashes(artifact)
            hidden_res = run_verify(artifact)
            self.assertNotEqual(hidden_res.returncode, 0)
            self.assertIn("Content-Security-Policy meta tag", hidden_res.stderr)

        # Lowercase Apache CSP header override in .htaccess must be caught even without --expected-htaccess.
        with tempfile.TemporaryDirectory() as tmp:
            artifact = build_valid_artifact(Path(tmp))
            ht = artifact / "public" / ".htaccess"
            ht.write_text(
                ht.read_text(encoding="utf-8") + '\nheader always set content-security-policy "default-src *"\n',
                encoding="utf-8",
            )
            rebuild_provenance_hashes(artifact)
            lc_res = run_verify(artifact, expected_htaccess=None)
            self.assertNotEqual(lc_res.returncode, 0)
            self.assertIn("header-only frame-ancestors CSP", lc_res.stderr)

    def test_validates_version_metadata_and_robots_indexing_consistency(self):
        with tempfile.TemporaryDirectory() as tmp:
            artifact = build_valid_artifact(Path(tmp))
            idx = artifact / "public" / "index.html"
            ver_path = artifact / "public" / "version.json"

            # indexingAllowed=True with noindex omitted passes.
            idx.write_text(
                idx.read_text(encoding="utf-8").replace('<meta name="robots" content="noindex" />', ""),
                encoding="utf-8",
            )
            ver = json.loads(ver_path.read_text(encoding="utf-8"))
            ver["indexingAllowed"] = True
            ver_path.write_text(json.dumps(ver, indent=2) + "\n", encoding="utf-8")
            rebuild_provenance_hashes(artifact)
            ok = run_verify(artifact)
            self.assertEqual(ok.returncode, 0, ok.stderr)

            # indexingAllowed=False without noindex fails.
            ver["indexingAllowed"] = False
            ver_path.write_text(json.dumps(ver, indent=2) + "\n", encoding="utf-8")
            rebuild_provenance_hashes(artifact)
            missing_noindex = run_verify(artifact)
            self.assertNotEqual(missing_noindex.returncode, 0)
            self.assertIn("missing robots noindex", missing_noindex.stderr)

            # indexingAllowed=True while noindex is still present fails.
            idx.write_text(
                idx.read_text(encoding="utf-8").replace(
                    "</head>", '<meta name="robots" content="noindex" /></head>'
                ),
                encoding="utf-8",
            )
            ver["indexingAllowed"] = True
            ver_path.write_text(json.dumps(ver, indent=2) + "\n", encoding="utf-8")
            rebuild_provenance_hashes(artifact)
            unexpected_noindex = run_verify(artifact)
            self.assertNotEqual(unexpected_noindex.returncode, 0)
            self.assertIn("contains robots noindex", unexpected_noindex.stderr)

            # Non-boolean controlsEnabled or empty apiBase fails.
            ver["indexingAllowed"] = False
            ver["controlsEnabled"] = "yes"
            ver_path.write_text(json.dumps(ver, indent=2) + "\n", encoding="utf-8")
            rebuild_provenance_hashes(artifact)
            bad_bool = run_verify(artifact)
            self.assertNotEqual(bad_bool.returncode, 0)
            self.assertIn("controlsEnabled must be a boolean", bad_bool.stderr)

            ver["controlsEnabled"] = True
            ver["apiBase"] = ""
            ver_path.write_text(json.dumps(ver, indent=2) + "\n", encoding="utf-8")
            rebuild_provenance_hashes(artifact)
            bad_api = run_verify(artifact)
            self.assertNotEqual(bad_api.returncode, 0)
            self.assertIn("missing apiBase", bad_api.stderr)

    def test_rejects_wrong_sha_repo_or_run_id(self):
        with tempfile.TemporaryDirectory() as tmp:
            artifact = build_valid_artifact(Path(tmp))
            self.assertNotEqual(run_verify(artifact, sha="c" * 40).returncode, 0)
            self.assertNotEqual(run_verify(artifact, repo="Other/repo").returncode, 0)
            self.assertNotEqual(run_verify(artifact, run_id="111").returncode, 0)
            self.assertNotEqual(run_verify(artifact, workflow_commit="d" * 40).returncode, 0)
            other_htaccess = Path(tmp) / "other.htaccess"
            other_htaccess.write_text("# different\n", encoding="utf-8")
            result = run_verify(artifact, expected_htaccess=other_htaccess)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("does not match reviewed", result.stderr)

    def test_remote_release_handles_absent_cgi_bin_and_same_sha_rebuild_restore(self):
        remote_script = ROOT / "scripts/deploy/remote-release.sh"
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            docroot = home / "public_html" / "leaderboard.pickyour.ai"
            (docroot / ".well-known").mkdir(parents=True)
            (docroot / ".well-known" / "token.txt").write_text("ok\n", encoding="utf-8")
            # Intentionally omit cgi-bin to verify activate/restore do not abort under set -e.
            test_path = os.environ.get("PATH", "/usr/bin:/bin")
            if shutil.which("rsync") is None:
                shim_dir = home / "bin"
                shim_dir.mkdir()
                shim = shim_dir / "rsync"
                shim.write_text(
                    f"#!{sys.executable}\n"
                    "import os, shutil, sys\n"
                    "from pathlib import Path\n"
                    "excludes = set()\n"
                    "positional = []\n"
                    "for arg in sys.argv[1:]:\n"
                    "    if arg.startswith('--exclude=/'):\n"
                    "        excludes.add(arg[len('--exclude=/'):])\n"
                    "    elif not arg.startswith('-'):\n"
                    "        positional.append(arg)\n"
                    "src, dst = Path(positional[-2]), Path(positional[-1])\n"
                    "for child in list(dst.iterdir()):\n"
                    "    if child.name in excludes:\n"
                    "        continue\n"
                    "    if child.is_dir() and not child.is_symlink():\n"
                    "        shutil.rmtree(child)\n"
                    "    else:\n"
                    "        child.unlink()\n"
                    "for child in src.iterdir():\n"
                    "    if child.name in excludes:\n"
                    "        continue\n"
                    "    target = dst / child.name\n"
                    "    if child.is_dir():\n"
                    "        shutil.copytree(child, target, symlinks=False)\n"
                    "    else:\n"
                    "        shutil.copy2(child, target)\n",
                    encoding="utf-8",
                )
                shim.chmod(0o755)
                test_path = f"{shim_dir}:{test_path}"

            def run_remote(*args: str):
                return subprocess.run(
                    ["bash", str(remote_script), *args],
                    env={"PATH": test_path, "HOME": str(home)},
                    capture_output=True,
                    text=True,
                    check=False,
                )

            def write_release(target: Path, sha: str, marker: str, legacy: bool = False) -> None:
                (target / "assets").mkdir(parents=True, exist_ok=True)
                (target / "assets" / f"index-{marker}.js").write_text(f"console.log('{marker}');\n", encoding="utf-8")
                (target / "index.html").write_text(
                    '<!doctype html><html><head>'
                    f'<meta http-equiv="Content-Security-Policy" content="{FULL_META_CSP}">'
                    + ("" if legacy else '<meta name="robots" content="noindex" />')
                    + f'<script src="/assets/index-{marker}.js"></script></head>'
                    f'<body><div id="root">{marker}</div></body></html>\n',
                    encoding="utf-8",
                )
                (target / ".htaccess").write_bytes(HTACCESS.read_bytes())
                (target / "program-directory.json").write_bytes(PROGRAM_DIRECTORY.read_bytes())
                version = {
                    "app": "pick-your-ai-leaderboard",
                    "commit": sha,
                    "builtAt": "2026-12-08T19:00:00.000Z",
                    "version": "0.1.0",
                }
                if not legacy:
                    version.update({"apiBase": "/api/v1", "controlsEnabled": True, "indexingAllowed": False})
                (target / "version.json").write_text(json.dumps(version) + "\n", encoding="utf-8")

            def deploy(sha: str, marker: str) -> None:
                prep = run_remote("prepare", sha)
                self.assertEqual(prep.returncode, 0, prep.stderr)
                staging = Path(prep.stdout.strip())
                subprocess.run(["rm", "-rf", str(staging)], check=True)
                write_release(staging, sha, marker)
                fin = run_remote("finalize", sha)
                self.assertEqual(fin.returncode, 0, fin.stderr)

            sha1 = "1" * 40
            sha2 = "2" * 40
            prep1 = run_remote("prepare", sha1)
            self.assertEqual(prep1.returncode, 0, prep1.stderr)
            staging1 = Path(prep1.stdout.strip())
            write_release(staging1, sha1, "v1")
            self.assertEqual(run_remote("finalize", sha1).returncode, 0)
            act1 = run_remote("activate", sha1)
            self.assertEqual(act1.returncode, 0, act1.stderr)
            self.assertIn(">v1<", (docroot / "index.html").read_text(encoding="utf-8"))

            # Activate sha2, then re-deploy a broken rebuild of sha2 and restore -> must revert to v2 (not v2b) and keep previous=sha1.
            prep2 = run_remote("prepare", sha2)
            self.assertEqual(prep2.returncode, 0, prep2.stderr)
            staging2 = Path(prep2.stdout.strip())
            subprocess.run(["rm", "-rf", str(staging2)], check=True)
            write_release(staging2, sha2, "v2")
            self.assertEqual(run_remote("finalize", sha2).returncode, 0)
            self.assertEqual(run_remote("activate", sha2).returncode, 0)
            self.assertIn(">v2<", (docroot / "index.html").read_text(encoding="utf-8"))

            prep2b = run_remote("prepare", sha2)
            self.assertEqual(prep2b.returncode, 0, prep2b.stderr)
            staging2b = Path(prep2b.stdout.strip())
            subprocess.run(["rm", "-rf", str(staging2b)], check=True)
            write_release(staging2b, sha2, "v2b")
            self.assertEqual(run_remote("finalize", sha2).returncode, 0)
            self.assertEqual(run_remote("activate", sha2).returncode, 0)
            self.assertIn(">v2b<", (docroot / "index.html").read_text(encoding="utf-8"))

            rest2b = run_remote("restore", sha2)
            self.assertEqual(rest2b.returncode, 0, rest2b.stderr)
            self.assertIn(">v2<", (docroot / "index.html").read_text(encoding="utf-8"))
            status = run_remote("status")
            self.assertIn(f"current={sha2}", status.stdout)
            self.assertIn(f"previous={sha1}", status.stdout)
            self.assertEqual((docroot / ".well-known" / "token.txt").read_text(encoding="utf-8"), "ok\n")

            def live_marker() -> str:
                return (docroot / "index.html").read_text(encoding="utf-8")

            # Two more same-SHA rebuilds, each activated and verified: a failed third one must
            # restore the build that was live just before it (v2d), not an older one (v2c).
            deploy(sha2, "v2c")
            self.assertEqual(run_remote("activate", sha2).returncode, 0)
            deploy(sha2, "v2d")
            self.assertEqual(run_remote("activate", sha2).returncode, 0)
            deploy(sha2, "v2e")
            self.assertEqual(run_remote("activate", sha2).returncode, 0)
            self.assertIn(">v2e<", live_marker())
            rest = run_remote("restore", sha2)
            self.assertEqual(rest.returncode, 0, rest.stderr)
            self.assertIn(">v2d<", live_marker())

            # Two rebuilds finalized before either is activated: restore still returns the live build.
            deploy(sha2, "v2f")
            deploy(sha2, "v2g")
            self.assertEqual(run_remote("activate", sha2).returncode, 0)
            self.assertIn(">v2g<", live_marker())
            rest = run_remote("restore", sha2)
            self.assertEqual(rest.returncode, 0, rest.stderr)
            self.assertIn(">v2d<", live_marker())

            # Re-activating the live build keeps it as the restore target.
            self.assertEqual(run_remote("activate", sha2).returncode, 0)
            rest = run_remote("restore", sha2)
            self.assertEqual(rest.returncode, 0, rest.stderr)
            self.assertIn(">v2d<", live_marker())

            # A release built before version.json gained apiBase/controlsEnabled/indexingAllowed
            # can still be auto-restored after the first deploy that uses the stricter checks,
            # but it does not pass the strict validate used for new releases.
            sha3 = "3" * 40
            sha4 = "4" * 40
            releases = home / "leaderboard-releases"
            write_release(releases / sha3, sha3, "legacy", legacy=True)
            self.assertNotEqual(run_remote("validate", sha3).returncode, 0)
            (releases / ".state" / "current").write_text(sha3 + "\n", encoding="utf-8")
            (releases / ".state" / "live_build").unlink()
            deploy(sha4, "v4")
            self.assertEqual(run_remote("activate", sha4).returncode, 0)
            self.assertIn(">v4<", live_marker())
            rest = run_remote("restore", sha4)
            self.assertEqual(rest.returncode, 0, rest.stderr)
            self.assertIn(">legacy<", live_marker())
            self.assertIn(f"current={sha3}", run_remote("status").stdout)


if __name__ == "__main__":
    unittest.main()
