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

        script_text = script.read_text(encoding="utf-8")
        # Root-owned state parent prevents service-user directory swap attacks; O_NOFOLLOW eliminates TOCTOU
        self.assertIn('ensure_dir(state_root, 0o750, "root", service_group)', script_text)
        self.assertIn("os.O_NOFOLLOW", script_text)
        self.assertIn("check_owner(", script_text)

        with tempfile.TemporaryDirectory() as tmp:
            env = {**os.environ, "ROOT_PREFIX": tmp, "SKIP_CHOWN": "1"}
            run = subprocess.run(["bash", str(script)], env=env, capture_output=True, text=True)
            self.assertEqual(run.returncode, 0, run.stderr)

            expected_modes = {
                "opt/leaderboard": 0o755,
                "opt/leaderboard/releases": 0o755,
                "etc/leaderboard": 0o750,
                "etc/leaderboard/tls": 0o700,
                "etc/leaderboard/backup": 0o700,
                "var/lib/leaderboard": 0o750,
                "var/lib/leaderboard/controls": 0o700,
                "var/lib/leaderboard/checkpoints": 0o700,
                "var/lib/leaderboard/checkpoint-authority": 0o700,
                "var/lib/leaderboard/backups": 0o700,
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

            # Seed SQLite DB + journal/WAL/SHM + secret/cert files with permissive modes, then verify hardening
            seeded = {
                "var/lib/leaderboard/controls/controls.sqlite": 0o600,
                "var/lib/leaderboard/controls/controls.sqlite-journal": 0o600,
                "var/lib/leaderboard/controls/controls.sqlite-wal": 0o600,
                "var/lib/leaderboard/controls/controls.sqlite-shm": 0o600,
                "etc/leaderboard/runtime.env": 0o640,
                "etc/leaderboard/secrets.env": 0o600,
                "etc/leaderboard/host-config.json": 0o640,
                "etc/leaderboard/ca-certificate.crt": 0o644,
                "etc/leaderboard/github-app.pem": 0o640,
                "etc/leaderboard/nginx-origin-secret.conf": 0o600,
                "etc/leaderboard/tls/origin-cert.pem": 0o644,
                "etc/leaderboard/tls/origin-key.pem": 0o600,
                "etc/leaderboard/backup/backup-key.bin": 0o600,
                "etc/leaderboard/backup/backup.env": 0o600,
            }
            for rel in seeded:
                f = pathlib.Path(tmp) / rel
                f.write_text("placeholder\n", encoding="utf-8")
                f.chmod(0o666)

            harden = subprocess.run(["bash", str(script)], env=env, capture_output=True, text=True)
            self.assertEqual(harden.returncode, 0, harden.stderr)
            for rel, want_mode in seeded.items():
                actual = stat.S_IMODE((pathlib.Path(tmp) / rel).stat().st_mode)
                self.assertEqual(actual, want_mode, f"{rel}: got {oct(actual)}, want {oct(want_mode)}")

            # --check must succeed when clean
            check_ok = subprocess.run(["bash", str(script), "--check"], env=env, capture_output=True, text=True)
            self.assertEqual(check_ok.returncode, 0, check_ok.stderr)

            # --check must fail when SQLite companion journal permissions drift
            journal = pathlib.Path(tmp) / "var/lib/leaderboard/controls/controls.sqlite-journal"
            journal.chmod(0o644)
            check_drift = subprocess.run(["bash", str(script), "--check"], env=env, capture_output=True, text=True)
            self.assertNotEqual(check_drift.returncode, 0)
            self.assertIn("expected 600", check_drift.stderr)

    def test_bootstrap_script_rejects_symlinks_and_hardlinks_at_managed_paths(self):
        script = HOSTING_DIR / "scripts" / "bootstrap-vm.sh"

        # 1. Symlinked authority directory into checkpoints must be rejected
        with tempfile.TemporaryDirectory() as tmp:
            env = {**os.environ, "ROOT_PREFIX": tmp, "SKIP_CHOWN": "1"}
            base = pathlib.Path(tmp) / "var/lib/leaderboard"
            (base / "checkpoints").mkdir(parents=True)
            (base / "checkpoint-authority").symlink_to(base / "checkpoints")

            result = subprocess.run(["bash", str(script)], env=env, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Refusing symlink", result.stderr)

        # 2. Symlinked SQLite file inside controls/ must be rejected (O_NOFOLLOW)
        with tempfile.TemporaryDirectory() as tmp:
            env = {**os.environ, "ROOT_PREFIX": tmp, "SKIP_CHOWN": "1"}
            init = subprocess.run(["bash", str(script)], env=env, capture_output=True, text=True)
            self.assertEqual(init.returncode, 0, init.stderr)
            target = pathlib.Path(tmp) / "etc/leaderboard/runtime.env"
            target.write_text("secret\n", encoding="utf-8")
            (pathlib.Path(tmp) / "var/lib/leaderboard/controls/controls.sqlite").symlink_to(target)

            result = subprocess.run(["bash", str(script)], env=env, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Refusing symlink", result.stderr)

        # 3. Hardlinked SQLite file inside controls/ must be rejected (st_nlink != 1)
        with tempfile.TemporaryDirectory() as tmp:
            env = {**os.environ, "ROOT_PREFIX": tmp, "SKIP_CHOWN": "1"}
            init = subprocess.run(["bash", str(script)], env=env, capture_output=True, text=True)
            self.assertEqual(init.returncode, 0, init.stderr)
            target = pathlib.Path(tmp) / "decoy.txt"
            target.write_text("decoy\n", encoding="utf-8")
            os.link(target, pathlib.Path(tmp) / "var/lib/leaderboard/controls/controls.sqlite")

            result = subprocess.run(["bash", str(script)], env=env, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Refusing hardlinked file", result.stderr)

    def test_nginx_backend_config_security_and_routing_contract(self):
        conf_path = HOSTING_DIR / "nginx" / "leaderboard-backend.conf"
        secret_example_path = HOSTING_DIR / "nginx" / "nginx-origin-secret.conf.example"
        conf = conf_path.read_text(encoding="utf-8")
        secret_example = secret_example_path.read_text(encoding="utf-8")
        code = _strip_comments(conf)

        # Balanced braces
        self.assertEqual(code.count("{"), code.count("}"), "Unbalanced braces in nginx config")

        # TLS-only listener (no port 80), default_server, TLS 1.2/1.3, server-level gzip off, hardening
        self.assertRegex(code, r"listen\s+443\s+ssl\s+http2\s+default_server;")
        self.assertRegex(code, r"listen\s+\[::\]:443\s+ssl\s+http2\s+default_server;")
        self.assertNotRegex(code, r"listen\s+(?:\[::\]:)?80\b")
        self.assertIn("ssl_protocols TLSv1.2 TLSv1.3;", code)
        self.assertIn("server_tokens off;", code)
        self.assertIn("merge_slashes off;", code)
        self.assertIn("gzip off;", code)
        self.assertIn("large_client_header_buffers 4 64k;", code)

        # PII-safe access log: logs $uri, never query strings or secrets
        self.assertIn('"$uri"', code)
        for forbidden_var in ("$request_uri", "$query_string", "$http_cookie", "$http_x_edge_origin_secret"):
            self.assertNotIn(forbidden_var, code, f"Forbidden variable {forbidden_var} found in nginx conf")
        log_format_block = re.search(r"log_format\s+leaderboard_edge.*?;", code, re.DOTALL)
        self.assertIsNotNone(log_format_block)
        self.assertNotIn("$args", log_format_block.group(0))

        # Shared origin-auth verification and secret example
        self.assertIn("map_hash_bucket_size 128;", code)
        self.assertIn("include /etc/leaderboard/nginx-origin-secret.conf;", code)
        self.assertRegex(code, r"if\s*\(\$edge_origin_authorized\s*!=\s*1\)\s*\{\s*return\s+403;\s*\}")
        self.assertIn("map $http_x_edge_origin_secret $edge_origin_authorized", secret_example)
        self.assertIn("default 0;", secret_example)

        # Three exact loopback Node listeners with keepalive_timeout < Node's 5s on public/controls, none on webhook
        self.assertIn("server 127.0.0.1:3001;", code)
        self.assertIn("server 127.0.0.1:3002;", code)
        self.assertIn("server 127.0.0.1:3003;", code)
        self.assertEqual(code.count("keepalive_timeout 4s;"), 2)
        webhook_upstream = re.search(r"upstream\s+leaderboard_webhook\s*\{[^}]*\}", code)
        self.assertIsNotNone(webhook_upstream)
        self.assertNotIn("keepalive", webhook_upstream.group(0))

        locations = _extract_location_blocks(conf)
        expected_locations = {"= /api/v1/updates", "= /api/v1", "^~ /api/v1/", "^~ /controls/", "= /webhooks/github", "/"}
        self.assertEqual(set(locations.keys()), expected_locations)

        # Every proxied location must strip X-Edge-Origin-Secret, set Allow on 405, and omit trailing proxy_pass URI
        for loc_key in ("= /api/v1/updates", "= /api/v1", "^~ /api/v1/", "^~ /controls/", "= /webhooks/github"):
            body = _strip_comments(locations[loc_key])
            self.assertIn('proxy_set_header X-Edge-Origin-Secret "";', body, f"{loc_key} must strip origin secret")
            self.assertIn("proxy_buffering off;", body, f"{loc_key} must disable response buffering")
            self.assertIn("proxy_cache off;", body, f"{loc_key} must disable nginx proxy cache")
            self.assertIn("add_header Allow", body, f"{loc_key} must send Allow header on 405")
            self.assertRegex(
                body,
                r"proxy_pass\s+http://leaderboard_(?:public|controls|webhook);",
                f"{loc_key} proxy_pass must omit trailing URI",
            )

        # SSE-specific guarantees (including header dedup)
        sse = _strip_comments(locations["= /api/v1/updates"])
        self.assertIn("proxy_pass http://leaderboard_public;", sse)
        self.assertIn("proxy_hide_header X-Accel-Buffering;", sse)
        self.assertIn("proxy_hide_header Cache-Control;", sse)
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
        self.assertIn('if ($args != "")', webhook)
        self.assertIn("if ($request_method != POST)", webhook)
        self.assertIn('if ($http_content_encoding != "")', webhook)
        self.assertIn('proxy_set_header Connection "close";', webhook)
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
            # Verify zero-downtime rotation with two 64-hex synthetic secrets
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
                .replace("listen 443 ssl http2 default_server;", f"listen 127.0.0.1:{test_port} ssl http2 default_server;")
                .replace("listen [::]:443 ssl http2 default_server;", "# IPv6 omitted in unprivileged test bind")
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
            "readlink -f /opt/leaderboard/current",
            "infra/host/server.mjs",
            "ProtectSystem=strict",
            "ReadWritePaths=/var/lib/leaderboard",
            "InaccessiblePaths=/etc/leaderboard/tls /etc/leaderboard/backup /etc/leaderboard/nginx-origin-secret.conf /var/lib/leaderboard/backups",
            "KillSignal=SIGTERM",
            "TimeoutStopSec=90s",
            "UMask=0077",
            "NoNewPrivileges=true",
        ):
            self.assertIn(required, unit)
        # Do not pin single files with ReadOnlyPaths= (breaks atomic CA rotation / missing-file start)
        self.assertNotIn("ReadOnlyPaths=", unit)
        # Do not couple HTTP listeners to apps/worker's exit-on-batch-error CLI
        self.assertNotIn("apps/worker/dist/index.js", unit)

        env_template = (HOSTING_DIR / "env" / "runtime.env.example").read_text(encoding="utf-8")
        self.assertIn("LEADERBOARD_CONFIG_PATH=/etc/leaderboard/host-config.json", env_template)
        self.assertIn("LEADERBOARD_PUBLIC_ORIGIN=https://staging.leaderboard.pickyour.ai", env_template)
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
        self.assertIn("GITHUB_WEBHOOK_SECRET_PREVIOUS=", env_template)
        # Backup encryption key must NEVER be exposed to the network-facing runtime
        self.assertNotIn("BACKUP_ENCRYPTION_KEY", env_template)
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

        versions_tf = _strip_comments((tf_dir / "versions.tf").read_text(encoding="utf-8"))
        main_tf = _strip_comments((tf_dir / "main.tf").read_text(encoding="utf-8"))
        variables_tf = (tf_dir / "variables.tf").read_text(encoding="utf-8")
        outputs_tf = (tf_dir / "outputs.tf").read_text(encoding="utf-8")

        # Provider pin supports backup_policy (>= 2.44)
        self.assertIn('version = "~> 2.44"', versions_tf)

        # Isolated VPC, single Droplet with daily backups & prevent_destroy, Managed PG 17 node_count = 1, no autoscaling
        self.assertIn('resource "digitalocean_vpc" "env"', main_tf)
        self.assertIn('resource "digitalocean_droplet" "backend"', main_tf)
        self.assertIn('plan = "daily"', main_tf)
        self.assertEqual(main_tf.count("prevent_destroy = true"), 2)
        self.assertNotIn("digitalocean_database_replica", main_tf)
        self.assertNotIn("autoscale", main_tf.lower())
        self.assertIn('engine               = "pg"', main_tf)
        self.assertIn("node_count           = 1", main_tf)
        self.assertIn("storage_size_mib     = var.postgres_storage_size_mib", main_tf)
        self.assertIn("private_network_uuid = digitalocean_vpc.env.id", main_tf)
        self.assertIn('resource "digitalocean_database_user" "migrator"', main_tf)
        self.assertIn('resource "digitalocean_database_user" "app"', main_tf)
        self.assertIn('default     = "17"', variables_tf)
        self.assertIn('var.postgres_version == "17"', variables_tf)

        # Strict non-/0 and IPv6-capable CIDR validations
        self.assertIn('tonumber(split("/", c)[1]) > 0', variables_tf)
        self.assertIn("can(cidrhost(c, 0))", variables_tf)
        self.assertIn("cidrsubnet(var.vpc_ip_range, 0, 0) == var.vpc_ip_range", variables_tf)

        # Database firewall restricted to Droplet (no 0.0.0.0/0)
        self.assertIn('resource "digitalocean_database_firewall" "postgres"', main_tf)
        self.assertIn('type  = "droplet"', main_tf)
        self.assertIn("value = digitalocean_droplet.backend.id", main_tf)

        # Droplet firewall: inbound 443 Cloudflare-only + 22 admin-only; never inbound 80 or loopback ports; outbound icmp allowed
        inbound_blocks = re.findall(r"inbound_rule\s*\{[^}]*\}", main_tf)
        self.assertEqual(len(inbound_blocks), 2)
        inbound_joined = "\n".join(inbound_blocks)
        self.assertIn('port_range       = "443"', inbound_joined)
        self.assertIn("source_addresses = concat(var.cloudflare_ipv4_cidrs, var.cloudflare_ipv6_cidrs)", inbound_joined)
        self.assertIn('port_range       = "22"', inbound_joined)
        self.assertIn("source_addresses = var.admin_ssh_cidrs", inbound_joined)
        self.assertNotRegex(inbound_joined, r'port_range\s*=\s*"(?:80|3001|3002|3003)"')
        self.assertIn('protocol              = "icmp"', main_tf)

        # Outputs expose IPv6 + migrator role, never DB passwords
        self.assertIn('output "droplet_ipv6_public"', outputs_tf)
        self.assertIn('output "postgres_migrator_user"', outputs_tf)
        self.assertNotIn(".password", outputs_tf)

        # Staging and production VPC CIDRs must differ
        staging_vars = (tf_dir / "staging.tfvars.example").read_text(encoding="utf-8")
        prod_vars = (tf_dir / "production.tfvars.example").read_text(encoding="utf-8")
        staging_cidr = re.search(r'vpc_ip_range\s*=\s*"([^"]+)"', staging_vars)
        prod_cidr = re.search(r'vpc_ip_range\s*=\s*"([^"]+)"', prod_vars)
        self.assertIsNotNone(staging_cidr)
        self.assertIsNotNone(prod_cidr)
        self.assertNotEqual(staging_cidr.group(1), prod_cidr.group(1))

        # If tofu or terraform is available on PATH, verify HCL formatting / syntax
        tf_bin = shutil.which("tofu") or shutil.which("terraform")
        if tf_bin:
            fmt = subprocess.run([tf_bin, "fmt", "-check", "-recursive", str(tf_dir)], capture_output=True, text=True)
            self.assertEqual(fmt.returncode, 0, f"{tf_bin} fmt -check failed:\n{fmt.stdout}\n{fmt.stderr}")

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
            "leaderboard_migrator_<env>",
            "$0.00",
            "$150.00/mo",
            "$180.00/mo",
            "$200.00",
            "Issue #25 owner",
            "Unassigned",
            "Addendum (2026-12-08): Cloudflare proxied split vs. 48 KiB URI ceiling (ADR)",
        ):
            self.assertIn(required, arch)

        readme = (HOSTING_DIR / "README.md").read_text(encoding="utf-8")
        for required in (
            "leaderboard_ingestion",
            "leaderboard_pipeline",
            "leaderboard_migrator_staging",
            "64 MiB",
            "AAAA",
            "infra/db/connection.mjs",
        ):
            self.assertIn(required, readme)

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
