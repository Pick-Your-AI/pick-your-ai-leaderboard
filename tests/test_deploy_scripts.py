import re
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


class DeployScriptTests(unittest.TestCase):
    def test_bash_syntax(self) -> None:
        for rel in (
            "scripts/deploy/verify-live.sh",
            "scripts/deploy/setup-ssh.sh",
            "scripts/deploy/remote-release.sh",
        ):
            res = subprocess.run(["bash", "-n", str(ROOT / rel)], capture_output=True, text=True)
            self.assertEqual(res.returncode, 0, f"bash -n failed for {rel}: {res.stderr}")

    def test_verify_live_avoids_origin_and_attack_probes(self) -> None:
        text = (ROOT / "scripts/deploy/verify-live.sh").read_text(encoding="utf-8")
        for forbidden in (
            "--connect-to",
            "ORIGIN_IP",
            "GODADDY_HOST",
            "/.htaccess",
            "does-not-exist",
            "/api/v1/health",
            "/controls/auth/login",
            "/webhooks/github",
            "/.well-known/pyai-nonexistent",
        ):
            self.assertNotIn(forbidden, text, f"unexpected probe/origin token in verify-live.sh: {forbidden}")
        for code in ("403", "429", "521"):
            self.assertIn(code, text, f"verify-live.sh should stop retries on HTTP {code}")

    def test_setup_ssh_multiplexes_and_limits_retries(self) -> None:
        text = (ROOT / "scripts/deploy/setup-ssh.sh").read_text(encoding="utf-8")
        for required in (
            "ControlMaster auto",
            "ControlPath ~/.ssh/pyai-leaderboard-%C",
            "ControlPersist 600",
            "ConnectionAttempts 3",
            "for attempt in 1;",
        ):
            self.assertIn(required, text)
        self.assertNotIn("for attempt in 1 2 3;", text)

    def test_remote_release_uses_host_lock_for_mutating_commands(self) -> None:
        text = (ROOT / "scripts/deploy/remote-release.sh").read_text(encoding="utf-8")
        self.assertIn('HOST_LOCK="$HOME/.deploy.lock"', text)
        self.assertIn('exec 8>"$HOST_LOCK"', text)
        self.assertIn("flock -w 300 8", text)
        self.assertIn("flock -w 300 9", text)
        for cmd in ("prepare", "finalize", "validate", "activate", "restore", "prune"):
            m = re.search(rf"^\s*{cmd}\)\n([\s\S]*?)^\s*;;", text, re.MULTILINE)
            self.assertIsNotNone(m, f"missing case {cmd}")
            self.assertIn("acquire_locks", m.group(1), f"{cmd} must call acquire_locks")
        status_m = re.search(r"^\s*status\)\n([\s\S]*?)^\s*;;", text, re.MULTILINE)
        self.assertIsNotNone(status_m)
        self.assertNotIn("acquire_locks", status_m.group(1))

    def test_deploy_workflow_closes_ssh_and_omits_job_godaddy_host(self) -> None:
        text = (ROOT / ".github/workflows/deploy-static.yml").read_text(encoding="utf-8")
        self.assertEqual(text.count("ssh -O exit pyai-leaderboard"), 2)
        self.assertEqual(text.count('if [ "$JOB_STATUS" = "success" ]'), 2)
        for m in re.finditer(r"^\s*verify-live\.sh.*$", text, re.MULTILINE):
            self.assertNotIn("GODADDY_HOST", m.group(0))

    def test_htaccess_rules_present(self) -> None:
        text = (ROOT / "deploy/.htaccess").read_text(encoding="utf-8")
        for required in (
            "RewriteRule (^|/)\\. - [F,L]",
            "RewriteRule ^(\\.well-known|cgi-bin)(/|$) - [NC,L]",
            "RewriteRule ^(api|controls|webhooks)(/|$) - [NC,R=404,L]",
            "RewriteRule ^ index.html [L]",
            "Cache-Control",
        ):
            self.assertIn(required, text)


if __name__ == "__main__":
    unittest.main()
