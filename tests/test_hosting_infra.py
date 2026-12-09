"""Validation tests for companion backend hosting IaC templates, nginx config, and bootstrap script."""

import json
import os
import pathlib
import re
import shutil
import socket
import stat
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
HOSTING_DIR = ROOT / "infra" / "hosting"


def _strip_comments(text: str) -> str:
    return "\n".join(line.split("#", 1)[0] for line in text.splitlines())


def _extract_location_blocks(nginx_text: str) -> dict[str, str]:
    """Parse top-level location blocks inside the server block by brace depth."""
    blocks: dict[str, str] = {}
    lines = nginx_text.splitlines()
    i = 0
    while i < len(lines):
        match = re.match(r"^\s*location\s+([^{]+?)\s*\{\s*$", lines[i])
        if not match:
            i += 1
            continue
        key = match.group(1).strip()
        depth = 1
        body_lines = []
        i += 1
        while i < len(lines) and depth > 0:
            line = lines[i]
            code = line.split("#", 1)[0]
            depth += code.count("{") - code.count("}")
            if depth > 0:
                body_lines.append(line)
            i += 1
        blocks[key] = "\n".join(body_lines)
    return blocks


class HostingInfraTests(unittest.TestCase):
    def test_bootstrap_script_syntax_and_mock_root_permissions(self):
        script = HOSTING_DIR / "scripts" / "bootstrap-vm.sh"
        syntax = subprocess.run(["bash", "-n", str(script)], capture_output=True, text=True)
        self.assertEqual(syntax.returncode, 0, syntax.stderr)

        with tempfile.TemporaryDirectory() as tmp:
            env = {**os.environ, "ROOT_PREFIX": tmp, "SKIP_CHOWN": "1"}
            run = subprocess.run(["bash", str(script)], env=env, capture_output=True, text=True)
            self.assertEqual(run.returncode, 0, run.stderr)

            expected_modes = {
                "opt/leaderboard": 0o755,
                "opt/leaderboard/releases": 0o755,
                "etc/leaderboard": 0o750,
                "etc/leaderboard/tls": 0o700,
                "var/lib/leaderboard": 0o750,
                "var/lib/leaderboard/controls": 0o700,
                "var/lib/leaderboard/checkpoints": 0o700,
                "var/lib/leaderboard/checkpoint-authority": 0o700,
            }
            for rel, expected_mode in expected_modes.items():
                path = pathlib.Path(tmp) / rel
                self.assertTrue(path.is_dir(), f"Missing {rel}")
                actual_mode = stat.S_IMODE(path.stat().st_mode)
                self.assertEqual(actual_mode, expected_mode, f"{rel}: got {oct(actual_mode)}, want {oct(expected_mode)}")

            # Verify checkpoint-authority is strictly outside checkpoints namespace
            checkpoints = (pathlib.Path(tmp) / "var/lib/leaderboard/checkpoints").resolve()
            authority = (pathlib.Path(tmp) / "var/lib/leaderboard/checkpoint-authority").resolve()
            self.assertNotEqual(checkpoints, authority)
            self.assertFalse(authority.is_relative_to(checkpoints))
            self.assertFalse(checkpoints.is_relative_to(authority))

            # Seed SQLite DB + secret files with permissive modes, then verify hardening
            db_file = pathlib.Path(tmp) / "var/lib/leaderboard/controls/controls.sqlite"
            env_file = pathlib.Path(tmp) / "etc/leaderboard/runtime.env"
            secret_file = pathlib.Path(tmp) / "etc/leaderboard/nginx-origin-secret.conf"
            key_file = pathlib.Path(tmp) / "etc/leaderboard/tls/origin-key.pem"
            for f in (db_file, env_file, secret_file, key_file):
                f.write_text("placeholder\n", encoding="utf-8")
                f.chmod(0o644)

            harden = subprocess.run(["bash", str(script)], env=env, capture_output=True, text=True)
            self.assertEqual(harden.returncode, 0, harden.stderr)
            self.assertEqual(stat.S_IMODE(db_file.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(env_file.stat().st_mode), 0o640)
            self.assertEqual(stat.S_IMODE(secret_file.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(key_file.stat().st_mode), 0o600)

            # --check must succeed when clean
            check_ok = subprocess.run(["bash", str(script), "--check"], env=env, capture_output=True, text=True)
            self.assertEqual(check_ok.returncode, 0, check_ok.stderr)

            # --check must fail when SQLite DB permissions drift
            db_file.chmod(0o644)
            check_drift = subprocess.run(["bash", str(script), "--check"], env=env, capture_output=True, text=True)
            self.assertNotEqual(check_drift.returncode, 0)
            self.assertIn("expected 600", check_drift.stderr)

    def test_bootstrap_script_rejects_symlinks_at_managed_paths(self):
        script = HOSTING_DIR / "scripts" / "bootstrap-vm.sh"
        with tempfile.TemporaryDirectory() as tmp:
            env = {**os.environ, "ROOT_PREFIX": tmp, "SKIP_CHOWN": "1"}
            base = pathlib.Path(tmp) / "var/lib/leaderboard"
            (base / "checkpoints").mkdir(parents=True)
            # Symlink checkpoint-authority into checkpoints must be rejected
            (base / "checkpoint-authority").symlink_to(base / "checkpoints")

            result = subprocess.run(["bash", str(script)], env=env, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Refusing symlink", result.stderr)

    def test_nginx_backend_config_security_and_routing_contract(self):
        conf_path = HOSTING_DIR / "nginx" / "leaderboard-backend.conf"
        secret_example_path = HOSTING_DIR / "nginx" / "nginx-origin-secret.conf.example"
        conf = conf_path.read_text(encoding="utf-8")
        secret_example = secret_example_path.read_text(encoding="utf-8")
        code = _strip_comments(conf)

        # Balanced braces
        self.assertEqual(code.count("{"), code.count("}"), "Unbalanced braces in nginx config")

        # TLS-only listener (no port 80), TLS 1.2/1.3, hardening
        self.assertRegex(code, r"listen\s+443\s+ssl\s+http2;")
        self.assertNotRegex(code, r"listen\s+(?:\[::\]:)?80\b")
        self.assertIn("ssl_protocols TLSv1.2 TLSv1.3;", code)
        self.assertIn("server_tokens off;", code)
        self.assertIn("merge_slashes off;", code)
        self.assertIn("large_client_header_buffers 4 64k;", code)

        # PII-safe access log: logs $uri, never query strings or secrets
        self.assertIn('"$uri"', code)
        for forbidden_var in ("$request_uri", "$args", "$query_string", "$http_cookie", "$http_x_edge_origin_secret"):
            self.assertNotIn(forbidden_var, code, f"Forbidden log/header variable {forbidden_var} found in nginx conf")

        # Shared origin-auth verification and secret example
        self.assertIn("map_hash_bucket_size 128;", code)
        self.assertIn("include /etc/leaderboard/nginx-origin-secret.conf;", code)
        self.assertRegex(code, r"if\s*\(\$edge_origin_authorized\s*!=\s*1\)\s*\{\s*return\s+403;\s*\}")
        self.assertIn("map $http_x_edge_origin_secret $edge_origin_authorized", secret_example)
        self.assertIn("default 0;", secret_example)

        # Three exact loopback Node listeners
        self.assertIn("server 127.0.0.1:3001;", code)
        self.assertIn("server 127.0.0.1:3002;", code)
        self.assertIn("server 127.0.0.1:3003;", code)

        locations = _extract_location_blocks(conf)
        expected_locations = {"= /api/v1/updates", "= /api/v1", "^~ /api/v1/", "^~ /controls/", "= /webhooks/github", "/"}
        self.assertEqual(set(locations.keys()), expected_locations)

        # Every proxied location must strip X-Edge-Origin-Secret and pass raw URI (no trailing slash on proxy_pass)
        for loc_key in ("= /api/v1/updates", "= /api/v1", "^~ /api/v1/", "^~ /controls/", "= /webhooks/github"):
            body = _strip_comments(locations[loc_key])
            self.assertIn('proxy_set_header X-Edge-Origin-Secret "";', body, f"{loc_key} must strip origin secret")
            self.assertIn("proxy_buffering off;", body, f"{loc_key} must disable response buffering")
            self.assertIn("proxy_cache off;", body, f"{loc_key} must disable nginx proxy cache")
            self.assertRegex(body, r"proxy_pass\s+http://leaderboard_(?:public|controls|webhook);", f"{loc_key} proxy_pass must omit trailing URI")

        # SSE-specific guarantees
        sse = _strip_comments(locations["= /api/v1/updates"])
        self.assertIn("proxy_pass http://leaderboard_public;", sse)
        self.assertIn("gzip off;", sse)
        self.assertIn("add_header X-Accel-Buffering no always;", sse)
        self.assertIn('add_header Cache-Control "no-store" always;', sse)

        # Controls-specific guarantees
        controls = _strip_comments(locations["^~ /controls/"])
        self.assertIn("proxy_pass http://leaderboard_controls;", controls)
        self.assertIn("proxy_redirect off;", controls)
        self.assertIn("client_max_body_size 1m;", controls)

        # Webhook-specific guarantees
        webhook = _strip_comments(locations["= /webhooks/github"])
        self.assertIn("proxy_pass http://leaderboard_webhook;", webhook)
        self.assertIn("if ($request_method != POST)", webhook)
        self.assertIn("client_max_body_size 1m;", webhook)
        self.assertIn("proxy_request_buffering off;", webhook)

        # Default location rejects everything else
        self.assertIn("return 404;", _strip_comments(locations["/"]))

        # If nginx binary is available on PATH, run real `nginx -t` syntax verification
        nginx_bin = shutil.which("nginx")
        if nginx_bin:
            self._run_real_nginx_test(nginx_bin, conf, secret_example)

    def _run_real_nginx_test(self, nginx_bin: str, conf_text: str, secret_example: str):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = pathlib.Path(tmp)
            cert = tmp_path / "origin-cert.pem"
            key = tmp_path / "origin-key.pem"
            subprocess.run(
                [
                    "openssl",
                    "req",
                    "-x509",
                    "-newkey",
                    "rsa:2048",
                    "-nodes",
                    "-keyout",
                    str(key),
                    "-out",
                    str(cert),
                    "-days",
                    "1",
                    "-subj",
                    "/CN=origin-test.leaderboard.pickyour.ai",
                ],
                check=True,
                capture_output=True,
            )
            secret_conf = tmp_path / "nginx-origin-secret.conf"
            # Also verify zero-downtime rotation with two 64-hex synthetic secrets
            rotated_secret_example = secret_example.replace(
                '"REPLACE_WITH_64_HEX_EDGE_ORIGIN_SECRET_FROM_SECRET_MANAGER" 1;',
                '"' + ("a" * 64) + '" 1;\n    "' + ("b" * 64) + '" 1;',
            )
            secret_conf.write_text(rotated_secret_example, encoding="utf-8")

            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
                probe.bind(("127.0.0.1", 0))
                test_port = probe.getsockname()[1]

            rewritten = (
                conf_text.replace("/etc/leaderboard/nginx-origin-secret.conf", str(secret_conf))
                .replace("/etc/leaderboard/tls/origin-cert.pem", str(cert))
                .replace("/etc/leaderboard/tls/origin-key.pem", str(key))
                .replace("/var/log/nginx/leaderboard-access.log", str(tmp_path / "access.log"))
                .replace("/var/log/nginx/leaderboard-error.log", str(tmp_path / "error.log"))
                .replace("listen 443 ssl http2;", f"listen 127.0.0.1:{test_port} ssl http2;")
                .replace("listen [::]:443 ssl http2;", f"# IPv6 omitted in unprivileged test bind")
            )
            backend_conf = tmp_path / "leaderboard-backend.conf"
            backend_conf.write_text(rewritten, encoding="utf-8")

            wrapper = tmp_path / "nginx.conf"
            wrapper.write_text(
                f"pid {tmp_path}/nginx.pid;\n"
                f"error_log {tmp_path}/master-error.log warn;\n"
                "events { worker_connections 64; }\n"
                "http {\n"
                f"    client_body_temp_path {tmp_path}/body;\n"
                f"    proxy_temp_path {tmp_path}/proxy;\n"
                f"    fastcgi_temp_path {tmp_path}/fastcgi;\n"
                f"    uwsgi_temp_path {tmp_path}/uwsgi;\n"
                f"    scgi_temp_path {tmp_path}/scgi;\n"
                f"    include {backend_conf};\n"
                "}\n",
                encoding="utf-8",
            )
            check = subprocess.run(
                [nginx_bin, "-e", str(tmp_path / "master-error.log"), "-t", "-c", str(wrapper)],
                capture_output=True,
                text=True,
            )
            self.assertEqual(check.returncode, 0, f"nginx -t failed:\n{check.stderr}")
            self.assertIn("syntax is ok", check.stderr)
            self.assertIn("test is successful", check.stderr)

    def test_systemd_unit_and_env_template_invariants(self):
        unit = (HOSTING_DIR / "systemd" / "leaderboard-runtime.service").read_text(encoding="utf-8")
        for required in (
            "User=leaderboard",
            "Group=leaderboard",
            "WorkingDirectory=/opt/leaderboard/current",
            "EnvironmentFile=/etc/leaderboard/runtime.env",
            "ProtectSystem=strict",
            "ReadOnlyPaths=/opt/leaderboard /etc/leaderboard/ca-certificate.crt",
            "ReadWritePaths=/var/lib/leaderboard",
            "KillSignal=SIGTERM",
            "TimeoutStopSec=90s",
            "UMask=0077",
            "NoNewPrivileges=true",
        ):
            self.assertIn(required, unit)

        env_template = (HOSTING_DIR / "env" / "runtime.env.example").read_text(encoding="utf-8")
        self.assertIn("LEADERBOARD_PUBLIC_HOST=127.0.0.1", env_template)
        self.assertIn("LEADERBOARD_PUBLIC_PORT=3001", env_template)
        self.assertIn("LEADERBOARD_CONTROLS_HOST=127.0.0.1", env_template)
        self.assertIn("LEADERBOARD_CONTROLS_PORT=3002", env_template)
        self.assertIn("LEADERBOARD_WEBHOOK_HOST=127.0.0.1", env_template)
        self.assertIn("LEADERBOARD_WEBHOOK_PORT=3003", env_template)
        self.assertIn("LEADERBOARD_CONTROLS_DB_PATH=/var/lib/leaderboard/controls/controls.sqlite", env_template)
        self.assertIn("LEADERBOARD_CHECKPOINTS_DIR=/var/lib/leaderboard/checkpoints", env_template)
        self.assertIn("LEADERBOARD_CHECKPOINT_AUTHORITY_DIR=/var/lib/leaderboard/checkpoint-authority", env_template)
        self.assertIn("sslmode=verify-full", env_template)
        self.assertIn("sslrootcert=/etc/leaderboard/ca-certificate.crt", env_template)
        self.assertIn("PGSSLROOTCERT=/etc/leaderboard/ca-certificate.crt", env_template)
        self.assertNotRegex(env_template, r"^VITE_", "runtime.env.example must not declare VITE_ variables")

        pool_match = re.search(r"^PG_POOL_MAX=(\d+)$", env_template, re.MULTILINE)
        self.assertIsNotNone(pool_match)
        self.assertLessEqual(int(pool_match.group(1)), 16)

    def test_terraform_templates_enforce_isolation_and_least_privilege(self):
        tf_dir = HOSTING_DIR / "terraform"
        for name in ("versions.tf", "variables.tf", "main.tf", "outputs.tf", "staging.tfvars.example", "production.tfvars.example"):
            content = (tf_dir / name).read_text(encoding="utf-8")
            code = _strip_comments(content)
            self.assertEqual(code.count("{"), code.count("}"), f"Unbalanced braces in {name}")
            self.assertEqual(code.count("["), code.count("]"), f"Unbalanced brackets in {name}")

        main_tf = _strip_comments((tf_dir / "main.tf").read_text(encoding="utf-8"))
        variables_tf = (tf_dir / "variables.tf").read_text(encoding="utf-8")
        outputs_tf = (tf_dir / "outputs.tf").read_text(encoding="utf-8")

        # Isolated VPC, single Droplet with daily backups, Managed PG 17 node_count = 1, no autoscaling
        self.assertIn('resource "digitalocean_vpc" "env"', main_tf)
        self.assertIn('resource "digitalocean_droplet" "backend"', main_tf)
        self.assertIn('plan = "daily"', main_tf)
        self.assertNotIn("digitalocean_database_replica", main_tf)
        self.assertNotIn("autoscale", main_tf.lower())
        self.assertIn('engine               = "pg"', main_tf)
        self.assertIn("node_count           = 1", main_tf)
        self.assertIn("private_network_uuid = digitalocean_vpc.env.id", main_tf)
        self.assertIn('default     = "17"', variables_tf)
        self.assertIn('var.postgres_version == "17"', variables_tf)

        # Database firewall restricted to Droplet (no 0.0.0.0/0)
        self.assertIn('resource "digitalocean_database_firewall" "postgres"', main_tf)
        self.assertIn('type  = "droplet"', main_tf)
        self.assertIn("value = digitalocean_droplet.backend.id", main_tf)

        # Droplet firewall: inbound 443 Cloudflare-only + 22 admin-only; never port 80 or loopback ports
        self.assertIn('port_range       = "443"', main_tf)
        self.assertIn("source_addresses = concat(var.cloudflare_ipv4_cidrs, var.cloudflare_ipv6_cidrs)", main_tf)
        self.assertIn('port_range       = "22"', main_tf)
        self.assertIn("source_addresses = var.admin_ssh_cidrs", main_tf)
        self.assertNotRegex(main_tf, r'port_range\s*=\s*"(?:80|3001|3002|3003)"')

        # Outputs must never expose DB password
        self.assertNotIn(".password", outputs_tf)

        # Staging and production VPC CIDRs must differ
        staging_vars = (tf_dir / "staging.tfvars.example").read_text(encoding="utf-8")
        prod_vars = (tf_dir / "production.tfvars.example").read_text(encoding="utf-8")
        staging_cidr = re.search(r'vpc_ip_range\s*=\s*"([^"]+)"', staging_vars)
        prod_cidr = re.search(r'vpc_ip_range\s*=\s*"([^"]+)"', prod_vars)
        self.assertIsNotNone(staging_cidr)
        self.assertIsNotNone(prod_cidr)
        self.assertNotEqual(staging_cidr.group(1), prod_cidr.group(1))

    def test_hosting_architecture_and_decision_register_invariants(self):
        arch = (ROOT / "docs" / "hosting-architecture.md").read_text(encoding="utf-8")
        for required in (
            "hosting-topology/v2",
            "/var/lib/leaderboard/controls/",
            "/var/lib/leaderboard/checkpoints/",
            "/var/lib/leaderboard/checkpoint-authority/",
            "/opt/leaderboard/",
            "X-Edge-Origin-Secret",
            "sslmode=verify-full",
            "PG_POOL_MAX=16",
            "proxy_buffering off",
            "$0.00",
            "$150.00/mo",
            "$180.00/mo",
            "$200.00",
            "Issue #25 owner",
            "Unassigned",
            "Addendum (2026-12-08): Cloudflare proxied split vs. 48 KiB URI ceiling (ADR)",
        ):
            self.assertIn(required, arch)

        decisions = json.loads((ROOT / "planning" / "decision-register.json").read_text(encoding="utf-8"))
        by_id = {entry["id"]: entry for entry in decisions}
        self.assertIn("hosting-topology/v2", by_id["DEC-01"]["decision"])
        self.assertIn("X-Edge-Origin-Secret", by_id["DEC-01"]["decision"])
        self.assertIn("hosting-topology/v2", by_id["DEC-05"]["decision"])
        self.assertIn("USD 150 and USD 180", by_id["DEC-05"]["decision"])
        self.assertIn("USD 200.00", by_id["DEC-05"]["decision"])

    def test_no_credentials_or_private_paths_committed_under_infra_hosting(self):
        secret_patterns = [
            re.compile(r"gh[pousr]_[A-Za-z0-9]{20,}"),
            re.compile(r"github_pat_[A-Za-z0-9_]{20,}"),
            re.compile(r"dop_v1_[A-Za-z0-9]{20,}"),
            re.compile(r"-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----"),
            re.compile(r"/home/[^/\s]+/"),
            re.compile(r"/Users/[^/\s]+/"),
        ]
        for path in sorted(HOSTING_DIR.rglob("*")):
            if not path.is_file():
                continue
            text = path.read_text(encoding="utf-8")
            for pattern in secret_patterns:
                self.assertIsNone(pattern.search(text), f"{path.relative_to(ROOT)} matched forbidden pattern {pattern.pattern}")


if __name__ == "__main__":
    unittest.main()
