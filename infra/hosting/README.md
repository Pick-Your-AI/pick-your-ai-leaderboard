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
| [terraform/versions.tf](terraform/versions.tf), [variables.tf](terraform/variables.tf), [main.tf](terraform/main.tf), [outputs.tf](terraform/outputs.tf) | Per-environment DigitalOcean VPC, single `s-2vcpu-4gb` Droplet (daily backups), Managed PostgreSQL 17 (`db-s-1vcpu-1gb`, autoscaling disabled), DB trusted-source firewall, and Cloud Firewall (`443/tcp` Cloudflare-only, `22/tcp` admin CIDRs only) |
| [terraform/staging.tfvars.example](terraform/staging.tfvars.example), [production.tfvars.example](terraform/production.tfvars.example) | Non-overlapping per-environment VPC variable templates (`10.42.0.0/20` staging vs. `10.43.0.0/20` production) |
| [scripts/bootstrap-vm.sh](scripts/bootstrap-vm.sh) | Idempotent VM directory/permission bootstrapper & `--check` auditor enforcing `/opt/leaderboard`, `/etc/leaderboard`, and `/var/lib/leaderboard/{controls,checkpoints,checkpoint-authority}` |
| [nginx/leaderboard-backend.conf](nginx/leaderboard-backend.conf) | Local nginx TLS reverse proxy enforcing `X-Edge-Origin-Secret`, stripping it before loopback, unbuffered SSE (`/api/v1/updates`), raw-byte webhooks (`/webhooks/github`), and cookie/302-preserving controls (`/controls/`) |
| [nginx/nginx-origin-secret.conf.example](nginx/nginx-origin-secret.conf.example) | Root-only `map` template for `/etc/leaderboard/nginx-origin-secret.conf` (zero-downtime secret rotation) |
| [systemd/leaderboard-runtime.service](systemd/leaderboard-runtime.service) | Hardened single-instance Node.js 24 systemd unit (`ProtectSystem=strict`, bounded `SIGTERM` drain) |
| [env/runtime.env.example](env/runtime.env.example) | Sanitized `/etc/leaderboard/runtime.env` contract (`sslmode=verify-full`, `PG_POOL_MAX=16`, loopback ports) |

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
   PostgreSQL 17 clusters, distinct `EDGE_ORIGIN_SECRET` values, distinct GitHub
   App/OAuth/webhook secrets, and separate Terraform remote state files.
4. **Private backend exposure only:** Cloud Firewall allows `443/tcp` **only**
   from Cloudflare's published edge IPv4/IPv6 ranges and `22/tcp` **only** from
   explicit operator CIDRs (`admin_ssh_cidrs`). Port `80/tcp` and loopback ports
   `3001`–`3003` are never exposed publicly. Local nginx additionally returns
   `403` on any `:443` request missing the exact `X-Edge-Origin-Secret` header.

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
# Review plan carefully: verify 1 VPC, 1 Droplet (s-2vcpu-4gb, daily backups),
# 1 Managed PG 17 cluster (db-s-1vcpu-1gb, node_count=1, no autoscaling),
# DB firewall restricted to Droplet ID only, Cloud Firewall 443 Cloudflare-only.
tofu apply staging.tfplan
```

Create a **DNS-only** (grey cloud) `A` record in Cloudflare for the private
backend origin hostname (for example `origin-staging.leaderboard.pickyour.ai`
or `origin-prod.leaderboard.pickyour.ai`) pointing to `droplet_ipv4_public`.
This hostname is configured as `BACKEND_ORIGIN` on the corresponding
`edge-proxy` Worker environment and must never be advertised as a public URL.

---

## Step 2: Harden Managed PostgreSQL 17 (TLS + least-privilege role)

1. Download the cluster's CA certificate from DigitalOcean and install it on the
   backend VM at `/etc/leaderboard/ca-certificate.crt` (`chmod 0644`, owned
   `root:leaderboard`).
2. Verify private VPC connectivity from the backend VM using `sslmode=verify-full`
   (never `disable`, `prefer`, `require`, or `verify-ca`):
   ```sh
   psql "postgresql://doadmin@<postgres_private_host>:25060/leaderboard_staging?sslmode=verify-full&sslrootcert=/etc/leaderboard/ca-certificate.crt"
   ```
3. Using the managed admin role (`doadmin`, kept strictly outside
   `runtime.env`), lock down default `PUBLIC` privileges and grant least
   privilege to the non-superuser application role (`leaderboard_app_staging` or
   `leaderboard_app_production`):
   ```sql
   -- Run as doadmin against leaderboard_<env>
   REVOKE ALL ON DATABASE leaderboard_staging FROM PUBLIC;
   REVOKE CREATE ON SCHEMA public FROM PUBLIC;

   GRANT CONNECT, TEMP ON DATABASE leaderboard_staging TO leaderboard_app_staging;
   GRANT USAGE, CREATE ON SCHEMA public TO leaderboard_app_staging;
   GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO leaderboard_app_staging;
   GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO leaderboard_app_staging;

   ALTER DEFAULT PRIVILEGES IN SCHEMA public
     GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO leaderboard_app_staging;
   ALTER DEFAULT PRIVILEGES IN SCHEMA public
     GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO leaderboard_app_staging;
   ```
4. Confirm the role is **not** a superuser (`SELECT rolsuper FROM pg_roles WHERE rolname = 'leaderboard_app_staging';` returns `f`) and confirm `PG_POOL_MAX=16` in `/etc/leaderboard/runtime.env` (leaving 6 connections of headroom under the plan's 22-connection limit).

---

## Step 3: Bootstrap backend VM filesystem & install Node.js 24 + nginx

On the Ubuntu 24.04 LTS backend VM:

1. Install pinned **Node.js 24 LTS** (verified against repository lockfile
   requirements), `nginx`, `sqlite3`, and unattended OS security updates.
2. Run the idempotent directory and permission bootstrapper:
   ```sh
   sudo bash infra/hosting/scripts/bootstrap-vm.sh
   sudo bash infra/hosting/scripts/bootstrap-vm.sh --check
   ```
   This enforces:
   - `/opt/leaderboard/` and `/opt/leaderboard/releases/` → `0755` `root:root` (immutable release artifacts, read-only to `leaderboard`)
   - `/etc/leaderboard/` → `0750` `root:leaderboard`; `/etc/leaderboard/tls/` → `0700` `root:root`
   - `/var/lib/leaderboard/` → `0750` `leaderboard:leaderboard`
   - `/var/lib/leaderboard/controls/` → `0700` `leaderboard:leaderboard` (`*.sqlite` / `*.db` mode `0600`)
   - `/var/lib/leaderboard/checkpoints/` → `0700` `leaderboard:leaderboard`
   - `/var/lib/leaderboard/checkpoint-authority/` → `0700` `leaderboard:leaderboard` (strictly sibling outside `/var/lib/leaderboard/checkpoints/`)
3. Install Cloudflare Origin CA certificate and key for the private
   `BACKEND_ORIGIN` hostname at `/etc/leaderboard/tls/origin-cert.pem` (`0644`
   `root:root`) and `/etc/leaderboard/tls/origin-key.pem` (`0600` `root:root`).
4. Generate a 256-bit `EDGE_ORIGIN_SECRET` (`openssl rand -hex 32`), store it in
   the approved secret manager, install `/etc/leaderboard/nginx-origin-secret.conf`
   (`0600` `root:root`) from
   [nginx/nginx-origin-secret.conf.example](nginx/nginx-origin-secret.conf.example),
   and configure the same secret on the `edge-proxy` Cloudflare Worker.
5. Install the nginx reverse proxy config, disable the default site, validate
   syntax, and reload:
   ```sh
   sudo rm -f /etc/nginx/sites-enabled/default
   sudo install -m 0644 -o root -g root infra/hosting/nginx/leaderboard-backend.conf /etc/nginx/conf.d/leaderboard-backend.conf
   sudo nginx -t
   sudo systemctl enable --now nginx
   sudo systemctl reload nginx
   ```
6. Install `/etc/leaderboard/runtime.env` (`0640` `root:leaderboard`) from
   [env/runtime.env.example](env/runtime.env.example) using secrets fetched from
   the approved secret manager, install
   [systemd/leaderboard-runtime.service](systemd/leaderboard-runtime.service) to
   `/etc/systemd/system/leaderboard-runtime.service`, and run
   `sudo systemctl daemon-reload`.

---

## Step 4: Release deployment, migrations, drain, and recovery

1. **Immutable release rollout (`/opt/leaderboard/`):**
   - Build on CI/build host with the pinned lockfile and zero runtime secrets.
   - Stage the verified tarball/directory under `/opt/leaderboard/releases/<40-char-sha>` owned `root:root` (`0755` dirs, `0644` files), never writable by `leaderboard`.
2. **Bounded drain before migration or restart:**
   - Stop the single runtime with `sudo systemctl stop leaderboard-runtime.service` (`SIGTERM`, `TimeoutStopSec=90s`) and verify exit status `0` (`worker_stopped`) in `journalctl -u leaderboard-runtime.service` before running migrations or updating `/opt/leaderboard/current`.
   - Never interrupt an active SQLite transaction or kill the database beneath active work.
3. **Coordinated backup before migrations:**
   - Capture an application-consistent SQLite backup (`.backup` / SQLite Online Backup API), a `pg_dump` over `sslmode=verify-full`, and a manifest recording schema/policy versions, watermarks, control revision, and `/var/lib/leaderboard/checkpoint-authority/` state, encrypted with [infra/recovery/backup.mjs](../recovery/backup.mjs) and stored off-VM.
4. **Migrations on the VM:**
   - Run ingestion migrations and `migratePipeline(db)` against Managed PostgreSQL 17 and local `/var/lib/leaderboard/controls/controls.sqlite` on the owning VM while the runtime is stopped — never from a separate CI build runner.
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
- [ ] Staging drain (`SIGTERM` under active work) and coordinated restore drill (`#103`) completed with recorded timestamps and privacy-authority reconciliation.
- [ ] Zero credentials, zero `VITE_*` secrets, and zero automatic production deploys until launch receipt acceptance.
