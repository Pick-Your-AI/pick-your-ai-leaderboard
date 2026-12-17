# Companion Backend Hosting IaC & Provisioning Runbook

Provisioning templates and operational runbook for the companion single-instance
**Node.js 24 + Managed PostgreSQL 17** backend powering `/api/v1*`, `/controls/*`,
and `/webhooks/github` behind `https://leaderboard.pickyour.ai` under
**`hosting-topology/v2`** ([docs/hosting-architecture.md](../../docs/hosting-architecture.md)).

> [!IMPORTANT]
> These templates are **engineering blueprints and runbooks only**. Committing
> them does **not** provision DigitalOcean Droplets or Managed PostgreSQL
> clusters, authorize cloud spend, appoint operators, grant GitHub source
> access, or establish a live backend service. Provisioning requires completed
> issue [#25](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/25)
> ownership/billing sign-off and protected host implementation
> ([#48](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/48)).

## Contents

| File | Purpose |
| --- | --- |
| [terraform/versions.tf](terraform/versions.tf), [variables.tf](terraform/variables.tf), [main.tf](terraform/main.tf), [outputs.tf](terraform/outputs.tf) | Per-environment DigitalOcean VPC, single `s-2vcpu-4gb` Droplet (daily backups, `prevent_destroy`), Managed PostgreSQL 17 (`db-s-1vcpu-1gb`, autoscaling disabled, `prevent_destroy`, separate migrator/runtime roles), DB trusted-source firewall, and Cloud Firewall (`443/tcp` Cloudflare-only, `22/tcp` admin CIDRs only) |
| [terraform/staging.tfvars.example](terraform/staging.tfvars.example), [production.tfvars.example](terraform/production.tfvars.example) | Non-overlapping per-environment VPC variable templates (`10.42.0.0/20` staging vs. `10.43.0.0/20` production) |
| [scripts/bootstrap-vm.sh](scripts/bootstrap-vm.sh) | Idempotent TOCTOU-safe (`O_NOFOLLOW` + `dir_fd`) VM directory/ownership/permission bootstrapper & `--check` auditor enforcing `/opt/leaderboard`, `/etc/leaderboard` (including root-only `tls/` and `backup/`), and `/var/lib/leaderboard/{controls,checkpoints,checkpoint-authority}` |
| [nginx/leaderboard-backend.conf](nginx/leaderboard-backend.conf) | Local nginx TLS reverse proxy (`gzip off`, `keepalive_timeout 4s`, `map_hash_bucket_size 128`) enforcing `X-Edge-Origin-Secret`, stripping it before loopback, unbuffered SSE (`/api/v1/updates`), raw-byte webhooks (`/webhooks/github`), and cookie/302-preserving controls (`/controls/`) |
| [nginx/nginx-origin-secret.conf.example](nginx/nginx-origin-secret.conf.example) | Root-only `map` template for `/etc/leaderboard/nginx-origin-secret.conf` (zero-downtime secret rotation) |
| [systemd/leaderboard-runtime.service](systemd/leaderboard-runtime.service) | Hardened single-instance Node.js 24 systemd unit (`ProtectSystem=strict`, `InaccessiblePaths`, canonical symlink resolution, bounded `SIGTERM` drain) |
| [env/runtime.env.example](env/runtime.env.example) | Sanitized `/etc/leaderboard/runtime.env` contract (`sslmode=verify-full`, `PG_POOL_MAX=16`, loopback ports, distinct staging origin, webhook rotation var) |

## Architectural invariants (do not weaken)

1. **Hybrid split:** Static frontend assets (`apps/web/dist`) stay on GoDaddy
   cPanel (`~/public_html/leaderboard.pickyour.ai`, see
   [docs/DEPLOYMENT.md](../../docs/DEPLOYMENT.md)). Dynamic routes
   (`/api/v1*`, `/controls/*`, `/webhooks/github`) traverse Cloudflare's edge
   proxy Worker ([edge-proxy/src/index.ts](../../edge-proxy/src/index.ts)) to
   this backend VM over HTTPS with `X-Edge-Origin-Secret`.
2. **Single runtime instance per environment:** Run **exactly one** Node.js 24
   backend process per environment. [apps/controls/src/store.mjs](../../apps/controls/src/store.mjs)
   relies on synchronous `node:sqlite` transactions with an in-process
   publication hook, and [packages/github/src/checkpoints.ts](../../packages/github/src/checkpoints.ts)
   serializes repository checkpoints via an in-process lock map. Never create
   horizontal replicas or `@` systemd template instances without a separately
   reviewed cross-process redesign.
3. **Strict environment isolation:** Staging and production MUST run in separate
   unpeered VPCs (`10.42.0.0/20` vs. `10.43.0.0/20`), with distinct Managed
   PostgreSQL 17 clusters, distinct `EDGE_ORIGIN_SECRET` values, distinct public
   OAuth origins, distinct GitHub App/OAuth/webhook secrets, and separate
   Terraform remote state files.
4. **Private backend exposure only:** Cloud Firewall allows inbound `443/tcp`
   **only** from Cloudflare's published edge IPv4/IPv6 ranges and `22/tcp`
   **only** from explicit operator CIDRs (`admin_ssh_cidrs`). Inbound `80/tcp`
   and loopback ports `3001`–`3003` are never exposed publicly. Local nginx
   returns `403` on any `:443` request missing the exact `X-Edge-Origin-Secret`
   header; enabling Cloudflare Authenticated Origin Pulls (mTLS) is a tracked
   pre-production hardening gate (`#42`) so cryptographic mTLS pairs with
   nginx's hash-based secret check.

---

## Step 1: Provision isolated DigitalOcean infrastructure (staging first)

Before running `tofu`/`terraform`, confirm issue `#25` billing & owner sign-off
is recorded, confirm the `$150/mo` and `$180/mo` billing alerts are installed in
DigitalOcean under the `$200/mo` ceiling, and configure an encrypted remote
state backend dedicated to the target environment.

```sh
cd infra/hosting/terraform

# Refresh live Cloudflare edge CIDRs before planning:
#   curl -fsSL https://www.cloudflare.com/ips-v4
#   curl -fsSL https://www.cloudflare.com/ips-v6

# Copy staging.tfvars.example to an out-of-repo operator path and fill approved values.
export DIGITALOCEAN_TOKEN="<loaded-from-secret-manager>"
tofu init
tofu validate
tofu plan -var-file="/secure/operator/path/staging.tfvars" -out=staging.tfplan
# Review plan carefully: verify 1 VPC, 1 Droplet (s-2vcpu-4gb, daily backups, prevent_destroy),
# 1 Managed PG 17 cluster (db-s-1vcpu-1gb, node_count=1, no autoscaling, prevent_destroy),
# separate migrator/app DB roles, DB firewall restricted to Droplet ID only,
# and Cloud Firewall inbound 443 Cloudflare-only.
tofu apply staging.tfplan
```

Create **DNS-only** (grey cloud) `A` and `AAAA` records in Cloudflare for the
private backend origin hostname (for example
`origin-staging.leaderboard.pickyour.ai` or
`origin-prod.leaderboard.pickyour.ai`) pointing to `droplet_ipv4_public` and
`droplet_ipv6_public`. Configure that hostname as `BACKEND_ORIGIN` on the
corresponding `edge-proxy` Worker environment; never advertise it publicly.

---

## Step 2: Harden Managed PostgreSQL 17 (TLS + least-privilege schemas & roles)

Application tables live in dedicated **`leaderboard_ingestion`** and
**`leaderboard_pipeline`** schemas (not `public`). Separate the non-superuser
schema-owner/migrator role (`leaderboard_migrator_<env>`, used strictly during
stopped-runtime migrations) from the DML-only runtime role
(`leaderboard_app_<env>`, used in `/etc/leaderboard/runtime.env`):

1. Download the cluster's CA certificate from DigitalOcean and install it on the
   backend VM at `/etc/leaderboard/ca-certificate.crt` (`0644 root:leaderboard`).
2. Verify private VPC connectivity from the backend VM using `sslmode=verify-full`
   (never `disable`, `prefer`, `require`, or `verify-ca`):
   ```sh
   psql "postgresql://doadmin@<postgres_private_host>:25060/leaderboard_staging?sslmode=verify-full&sslrootcert=/etc/leaderboard/ca-certificate.crt"
   ```
3. Using the managed admin role (`doadmin`, kept strictly outside
   `runtime.env`), revoke `PUBLIC` access, pre-create both application schemas
   owned by `leaderboard_migrator_<env>`, and grant DML-only privileges to
   `leaderboard_app_<env>` (substitute `_production` for production):
   ```sql
   -- Run as doadmin against leaderboard_staging
   REVOKE ALL ON DATABASE leaderboard_staging FROM PUBLIC;
   REVOKE CREATE ON SCHEMA public FROM PUBLIC;

   -- Non-superuser migrator role: owns application schemas and may run CREATE SCHEMA IF NOT EXISTS
   GRANT CONNECT, TEMP, CREATE ON DATABASE leaderboard_staging TO leaderboard_migrator_staging;
   CREATE SCHEMA IF NOT EXISTS leaderboard_ingestion AUTHORIZATION leaderboard_migrator_staging;
   CREATE SCHEMA IF NOT EXISTS leaderboard_pipeline AUTHORIZATION leaderboard_migrator_staging;
   REVOKE ALL ON SCHEMA leaderboard_ingestion, leaderboard_pipeline FROM PUBLIC;

   -- Non-superuser runtime role: DML only (zero DDL / DROP / ALTER / trigger modification rights)
   GRANT CONNECT, TEMP ON DATABASE leaderboard_staging TO leaderboard_app_staging;
   GRANT USAGE ON SCHEMA leaderboard_ingestion, leaderboard_pipeline TO leaderboard_app_staging;
   GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA leaderboard_ingestion, leaderboard_pipeline TO leaderboard_app_staging;
   GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA leaderboard_ingestion, leaderboard_pipeline TO leaderboard_app_staging;

   ALTER DEFAULT PRIVILEGES FOR ROLE leaderboard_migrator_staging IN SCHEMA leaderboard_ingestion, leaderboard_pipeline
     GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO leaderboard_app_staging;
   ALTER DEFAULT PRIVILEGES FOR ROLE leaderboard_migrator_staging IN SCHEMA leaderboard_ingestion, leaderboard_pipeline
     GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO leaderboard_app_staging;
   ```
4. Confirm neither role is a superuser (`SELECT rolname, rolsuper FROM pg_roles WHERE rolname IN ('leaderboard_migrator_staging', 'leaderboard_app_staging');` returns `f` for both) and confirm `PG_POOL_MAX=16` in `/etc/leaderboard/runtime.env` (leaving 6 connections of headroom under the plan's 22-connection limit). Only the unified host runtime (issue #48) reads this value; nothing on `main` enforces it.

---

## Step 3: Bootstrap backend VM filesystem & install Node.js 24 + nginx

On the Ubuntu 24.04 LTS backend VM:

1. Install pinned **Node.js 24 LTS** (verified against repository lockfile
   requirements), `nginx`, `python3`, `sqlite3`, and unattended OS security
   updates. (Once APT sources in `/etc/apt/sources.list.d/ubuntu.sources` are
   switched to `https://`, operators may optionally narrow the Cloud Firewall's
   outbound `80/tcp` rule to `["169.254.169.254/32"]`.)
2. Run the idempotent TOCTOU-safe directory, ownership, and permission
   bootstrapper:
   ```sh
   sudo bash infra/hosting/scripts/bootstrap-vm.sh
   sudo bash infra/hosting/scripts/bootstrap-vm.sh --check
   ```
   This enforces:
   - `/opt/leaderboard/` and `/opt/leaderboard/releases/` → `0755` `root:root` (immutable release artifacts, read-only to `leaderboard`)
   - `/etc/leaderboard/` → `0750` `root:leaderboard`; `/etc/leaderboard/tls/` → `0700` `root:root`; `/etc/leaderboard/backup/` → `0700` `root:root`
   - `/var/lib/leaderboard/` → `0750` `root:leaderboard` (root-owned parent prevents `leaderboard` from swapping child directories)
   - `/var/lib/leaderboard/controls/` → `0700` `leaderboard:leaderboard` (`*.sqlite`, `*.db`, and `-journal`/`-wal`/`-shm` files mode `0600`, checked via `O_NOFOLLOW`)
   - `/var/lib/leaderboard/checkpoints/` → `0700` `leaderboard:leaderboard`
   - `/var/lib/leaderboard/checkpoint-authority/` → `0700` `leaderboard:leaderboard` (strictly sibling outside `/var/lib/leaderboard/checkpoints/`)
3. Install Cloudflare Origin CA certificate and key for the private
   `BACKEND_ORIGIN` hostname at `/etc/leaderboard/tls/origin-cert.pem` (`0644`
   `root:root`) and `/etc/leaderboard/tls/origin-key.pem` (`0600` `root:root`).
   Before production cutover (`#42`), also install Cloudflare's Origin Pull CA
   at `/etc/leaderboard/tls/cloudflare-origin-pull-ca.pem` and enable
   `ssl_verify_client on;` in nginx.
4. Generate a 256-bit `EDGE_ORIGIN_SECRET` (`openssl rand -hex 32`), store it in
   the approved secret manager, install `/etc/leaderboard/nginx-origin-secret.conf`
   (`0600` `root:root`) from
   [nginx/nginx-origin-secret.conf.example](nginx/nginx-origin-secret.conf.example),
   and configure the same secret on the `edge-proxy` Cloudflare Worker.
5. Store the 32-byte off-VM backup encryption key strictly outside the Node
   runtime at `/etc/leaderboard/backup/backup-key.bin` (`0600` `root:root`,
   never referenced in `runtime.env`).
6. Install the nginx reverse proxy config, disable the default site, enforce
   `0640 root:adm` + short local logrotate retention on
   `/var/log/nginx/leaderboard-error.log` (never ship raw nginx error logs
   unredacted because nginx error lines can include OAuth query strings),
   validate syntax, and reload:
   ```sh
   sudo rm -f /etc/nginx/sites-enabled/default
   sudo install -m 0644 -o root -g root infra/hosting/nginx/leaderboard-backend.conf /etc/nginx/conf.d/leaderboard-backend.conf
   sudo nginx -t
   sudo systemctl enable --now nginx
   sudo systemctl reload nginx
   ```
7. Install `/etc/leaderboard/runtime.env` (`0640` `root:leaderboard`) from
   [env/runtime.env.example](env/runtime.env.example) using secrets fetched from
   the approved secret manager (and `/etc/leaderboard/github-app.pem` `0640`
   `root:leaderboard`), install
   [systemd/leaderboard-runtime.service](systemd/leaderboard-runtime.service) to
   `/etc/systemd/system/leaderboard-runtime.service`, and run
   `sudo systemctl daemon-reload`.

---

## Step 4: Release deployment, migrations, drain, and recovery

1. **Immutable release rollout (`/opt/leaderboard/`):**
   - Build on CI/build host with the pinned lockfile and zero runtime secrets.
   - Stage the verified tarball/directory under `/opt/leaderboard/releases/<40-char-sha>` owned `root:root` (`0755` dirs, `0644` files), never writable by `leaderboard`.
   - Note that the single-process production server entrypoint (`host/protected-host-server.mjs`, tracked in `#48`) binds `runtime.start({ public, controls, webhook })` and runs `runtime.run()` so transient GitHub polling errors do not terminate the HTTP listeners (unlike `apps/worker`'s bounded exit-on-error CLI). `leaderboard-runtime.service` resolves `/opt/leaderboard/current` via `readlink -f` before `exec`'ing Node so `process.argv[1]` matches Node ESM's canonical `import.meta.url`.
2. **Bounded drain before migration or restart:**
   - Stop the single runtime with `sudo systemctl stop leaderboard-runtime.service` (`SIGTERM`, `TimeoutStopSec=90s`) and verify a clean drain exit in `journalctl -u leaderboard-runtime.service` before running migrations or updating `/opt/leaderboard/current`.
   - Never interrupt an active SQLite transaction or kill the database beneath active work.
3. **Coordinated backup before migrations:**
   - Capture an application-consistent SQLite backup (`.backup` / SQLite Online Backup API), a `pg_dump` over `sslmode=verify-full`, and a manifest recording schema/policy versions, watermarks, control revision, and `/var/lib/leaderboard/checkpoint-authority/` state.
   - Encrypt exports offline as `root` (or a dedicated backup account) using `/etc/leaderboard/backup/backup-key.bin` and [infra/recovery/backup.mjs](../recovery/backup.mjs), and ship the encrypted archive off-VM.
   - **Size bound:** `infra/recovery/backup.mjs` enforces a **`64 MiB` single-buffer `databaseDump` ceiling** (`maxBytes = 64 * 1024 * 1024`). Monitor compressed dump sizes before every release and compress/chunk or upgrade the backup wrapper before approaching 64 MiB.
4. **Migrations on the VM (using `leaderboard_migrator_<env>`):**
   - Note that the local development scaffold `npm run db:migrate` ([infra/db/connection.mjs](../db/connection.mjs)) intentionally refuses any non-localhost host or database name not ending in `_dev` or `_test`.
   - Run staging/production ingestion migrations and `migratePipeline(db)` on the owning VM while the runtime is stopped using the `#48` protected host migration command authenticated as `leaderboard_migrator_<env>` over `sslmode=verify-full`, plus local `/var/lib/leaderboard/controls/controls.sqlite` — never from a separate CI build runner.
5. **Switch symlink & verify:**
   - Atomically update `/opt/leaderboard/current` → `/opt/leaderboard/releases/<sha>`, re-run `sudo bash infra/hosting/scripts/bootstrap-vm.sh --check`, start `leaderboard-runtime.service`, and verify:
     - Loopback health probe succeeds locally: `curl -fsS http://127.0.0.1:3001/healthz`
     - Direct `:443` request without `X-Edge-Origin-Secret` returns HTTP `403`
     - Direct `:443` request with wrong secret returns HTTP `403`
     - Public `/healthz` via `:443` returns `403`/`404` (never exposed)
     - End-to-end Cloudflare edge checks succeed for `/api/v1/*`, `/api/v1/updates` (unbuffered SSE), `/controls/auth/login` (OAuth `302` + `__Host-controls_login` cookie), and signed `POST /webhooks/github`.

---

## Cost ceiling & pre-launch verification checklist

See [docs/hosting-architecture.md](../../docs/hosting-architecture.md#cost-model-and-operating-ceiling)
for the full cost breakdown (`$112.70–$117.70/mo` planned vs. `$200.00/mo`
ceiling, review/alert thresholds at `$150/mo` and `$180/mo`) and the issue
`#25` ownership sign-off table. Before enabling production traffic (`#131`):

- [ ] All five rows of the issue `#25` ownership sign-off table have named, attributable acceptance.
- [ ] URI-ceiling ADR Option (a) or Option (b) is explicitly approved and verified against live staging traffic.
- [ ] Staging and production VPC isolation verified (staging Droplet cannot connect to production Managed PostgreSQL).
- [ ] Cloudflare Authenticated Origin Pulls (mTLS) enabled on the origin nginx and zone (`#42`).
- [ ] Staging drain (`SIGTERM` under active work) and coordinated restore drill (`#103`) completed with recorded timestamps and privacy-authority reconciliation.
- [ ] Zero credentials, zero `VITE_*` secrets, and zero automatic production deploys until launch receipt acceptance.
