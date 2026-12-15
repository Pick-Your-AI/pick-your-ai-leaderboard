# Initial hosting architecture

Decision: **hosting-topology/v2** (superseding `hosting-topology/v1`), for
[LB-01.04](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/25).
DigitalOcean provider documentation checked **2026-10-18–19**; hybrid GoDaddy +
Cloudflare edge proxy + companion backend IaC templates added **2026-12-09**.
Review and merge adopt the engineering design and provisioning templates below
under the project owner's delegated authority. Actual backend provisioning,
billing sign-off, source activation, URI-ceiling ADR selection, and release
acceptance retain their existing gates.

## Selected boundary (hybrid static + companion backend)

Use the dedicated **Pick-Your-AI/pick-your-ai-leaderboard** repository and the
configured **leaderboard.pickyour.ai** public origin. Because GoDaddy cPanel
shared hosting (`107.180.118.46`, shared with `pickyour.ai` and
`voicedemo.pickyour.ai`) provides Apache static hosting only — with **no
Node.js 24 runtime** and **no PostgreSQL 17** — `hosting-topology/v2` splits
static web delivery and stateful backend execution cleanly behind the single
`https://leaderboard.pickyour.ai` origin:

1. **Static frontend SPA (GoDaddy cPanel behind Cloudflare):**
   - Built `apps/web/dist` artifacts (`index.html`, `.htaccess`, `version.json`,
     `program-directory.json`, hashed `/assets/*`) are deployed via zero-downtime
     SSH/rsync release management (`scripts/deploy/remote-release.sh`,
     `.github/workflows/deploy-static.yml`, documented in
     [DEPLOYMENT.md](DEPLOYMENT.md)) to the isolated cPanel docroot
     `~/public_html/leaderboard.pickyour.ai`.
   - Cloudflare proxies `leaderboard.pickyour.ai` in the `pickyour.ai` zone
     under **Full (strict)** SSL (Universal SSL at the edge, cPanel AutoSSL on
     the GoDaddy origin).
   - `deploy/.htaccess` returns HTTP `404` for `/api/*`, `/controls/*`, and
     `/webhooks/*` so GoDaddy never serves `index.html` if a backend route
     bypasses Cloudflare.
2. **Same-origin Cloudflare edge proxy Worker (`edge-proxy/`):**
   - Mounted on the `pickyour.ai` zone exclusively for
     `leaderboard.pickyour.ai/api/v1*`, `leaderboard.pickyour.ai/controls/*`,
     and `leaderboard.pickyour.ai/webhooks/github`
     ([edge-proxy/cloudflare.config.ts](../edge-proxy/cloudflare.config.ts),
     [edge-proxy/src/index.ts](../edge-proxy/src/index.ts)).
   - Forwards matched traffic to the environment's private `BACKEND_ORIGIN` over
     HTTPS with a shared origin-authentication header (`X-Edge-Origin-Secret`),
     preserving raw GitHub webhook bytes, OAuth 302 redirects, `__Host-*`
     cookies, SSE streaming, and `ETag`/`Cache-Control` semantics without
     edge-caching dynamic API responses.
3. **Companion single-instance Node.js 24 backend VM + Managed PostgreSQL 17
   (per isolated environment):**
   - Select one **DigitalOcean Droplet** (`s-2vcpu-4gb`, Ubuntu 24.04 LTS,
     initially Frankfurt `FRA1`) running local **nginx** + **one Node.js 24
     runtime instance**, paired with one dedicated **Managed PostgreSQL 17**
     cluster (`db-s-1vcpu-1gb`, 10 GiB minimum storage, autoscaling disabled)
     **per environment** (staging and production).
   - Staging and production have separate virtual machines, managed PostgreSQL
     17 clusters, persistent filesystems, credentials, origin secrets, and
     unpeered VPC networks.
   - The backend VM is reachable **only** from Cloudflare edge IPs on `443/tcp`
     (enforced by DigitalOcean Cloud Firewall) and only when the request carries
     the exact `X-Edge-Origin-Secret` header verified by local nginx (plus
     optional Cloudflare Authenticated Origin Pulls mTLS); arbitrary public
     traffic, port `80/tcp`, and direct loopback port exposure are blocked.
   - Concrete provisioning blueprints, nginx reverse-proxy config, systemd unit,
     VM directory bootstrap script, and runbook live in
     [infra/hosting/README.md](../infra/hosting/README.md).

This document and `infra/hosting/` are concrete engineering specifications and
provisioning templates — **not** a provisioned backend VM or database, paid
capacity reservation, measured sizing result, accepted operator roster, or live
backend service claim.

The provider's [regional availability](https://docs.digitalocean.com/platform/regional-availability/)
lists the selected VM, shared-CPU PostgreSQL 17, and daily backups in Frankfurt
(`FRA1`). Account quotas and immediately available capacity still require actual
provisioning readback. Keep the currently tested PostgreSQL **17** major version
for the first deployment; DigitalOcean supports it and the repository's
[local database](../compose.yaml) already selects it.

```mermaid
flowchart TD
  B["Browser and GitHub"] --> CF["Cloudflare Edge (leaderboard.pickyour.ai · Full strict TLS)"]
  CF -->|"/* static SPA & metadata"| GD["GoDaddy cPanel Origin (107.180.118.46 · ~/public_html/leaderboard.pickyour.ai)"]
  CF -->|"/api/v1*, /controls/*, /webhooks/github"| EW["Cloudflare Edge Proxy Worker (edge-proxy/ · TLS + X-Edge-Origin-Secret)"]
  EW -->|"443/tcp · Cloudflare IPs only"| NG["Backend VM local nginx (TLS + secret check + strip)"]
  NG -->|"/api/v1*, /api/v1/updates (SSE unbuffered)"| P1["Loopback public listener (127.0.0.1:3001)"]
  NG -->|"/controls/* (no redirect rewrite, cookies preserved)"| P2["Loopback controls listener (127.0.0.1:3002)"]
  NG -->|"/webhooks/github (POST raw bytes, <= 1 MiB)"| P3["Loopback webhook listener (127.0.0.1:3003)"]
  P1 --> R["One Node.js 24 runtime instance (/opt/leaderboard immutable)"]
  P2 --> R
  P3 --> R
  R --> S["Private VM state (/var/lib/leaderboard: controls, checkpoints, checkpoint-authority)"]
  R -->|"Isolated VPC · sslmode=verify-full · pool <= 16"| PG["Dedicated Managed PostgreSQL 17 (no autoscaling)"]
  S --> V["Verified coordinated encrypted backups (infra/recovery/backup.mjs)"]
  PG --> V
```

The deployable protected host module remains implementation work in
[#48](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/48).
Existing `npm run dev:*` commands and `compose.yaml` are development entry
points and must never be used as a production deployment. The
[worker entrypoint](worker-entrypoint.md) accepts a reviewed protected host
module and supplies no default source authorization or listener setup.

## Why one runtime instance

The source reviewed for this invariant is accepted
[`97e58618`](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/tree/97e58618431279544a5d867f7aaf0dec73ab2b52)
(verified unchanged in current `apps/controls/src/store.mjs` and
`packages/github/src/checkpoints.ts`).
[ControlStore](../apps/controls/src/store.mjs) uses synchronous `node:sqlite`
transactions (`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL`); its
publication hook must write through that same database transaction.
[createPipeline](../apps/pipeline/src/runtime.mjs) receives the controls store
and SQL adapter, binds the three loopback listeners (`public` `127.0.0.1:3001`,
`controls` `127.0.0.1:3002`, `webhook` `127.0.0.1:3003`), and drains workers
before the host closes its stores. Policy previews, public confirmation, and
[derived retirement](pipeline-derived-retirement.md) also depend on this private
state. A remote callback or second independently initialized store would break
those reviewed boundaries.

The [filesystem checkpoint store](../packages/github/src/checkpoints.ts)
serializes repository work via an in-process `repositoryOperations` queue; its
locks do **not** serialize across independent processes or VMs. Keep **exactly
one** Node.js 24 runtime instance and one collection scheduler per environment
(no horizontal replicas, no systemd template fan-out, no autoscaling group).
Adding replicas or separate writers requires a reviewed persistence and
cross-process coordination redesign plus new concurrency evidence. Plan brief
maintenance downtime for backend deploys and storage migrations in this initial
single-instance topology.

### Backend VM directory and permission layout

Keep immutable executable artifacts strictly separate from mutable private state.
Enforce this exact layout via
[infra/hosting/scripts/bootstrap-vm.sh](../infra/hosting/scripts/bootstrap-vm.sh)
and [infra/hosting/systemd/leaderboard-runtime.service](../infra/hosting/systemd/leaderboard-runtime.service):

| Path | Mode | Owner | Purpose and recovery rule |
| --- | --- | --- | --- |
| `/opt/leaderboard/` | `0755` | `root:root` | Immutable read-only release artifacts (`releases/<sha>`, `current` symlink) mounted read-only to the `leaderboard` service user; strictly separate from `/var/lib/leaderboard` |
| `/var/lib/leaderboard/` | `0750` | `root:leaderboard` | Root-owned private persistent state parent directory (prevents `leaderboard` from swapping child directories; never shared with `/opt/leaderboard` or public web roots) |
| `/var/lib/leaderboard/controls/` | `0700` | `leaderboard:leaderboard` | `node:sqlite` database (`controls.sqlite`, mode **`0600`**) and journals/WAL/SHM (`0600`); back up consistently with PostgreSQL and restore suppression/correction authority before opening readers |
| `/var/lib/leaderboard/checkpoints/` | `0700` | `leaderboard:leaderboard` | Collector checkpoint payloads; preserve acknowledged progress across restarts and apply the approved payload retention policy |
| `/var/lib/leaderboard/checkpoint-authority/` | `0700` | `leaderboard:leaderboard` | Repository-retirement tombstones; a private sibling **strictly outside** the `/var/lib/leaderboard/checkpoints/` payload namespace, retained independently of cache expiry or payload restoration |
| `/etc/leaderboard/` | `0750` | `root:leaderboard` | Root-managed runtime environment (`runtime.env` `0640 root:leaderboard`), Managed PostgreSQL CA (`ca-certificate.crt` `0644 root:leaderboard`), GitHub App key (`github-app.pem` `0640 root:leaderboard`), and root-only nginx/backup secrets (`tls/` `0700`, `backup/` `0700`, `nginx-origin-secret.conf` `0600` — hidden via systemd `InaccessiblePaths`) |

Every client and restart must use the same authority directory. Restoring older
checkpoint payloads must never replace current retirement authority with an
older copy. The [checkpoint-retirement contract](repository-checkpoint-retirement.md)
explains why missing or relocated tombstones can otherwise re-enable retired
data. Inventory any additional enabled private store or Git mirror before
deployment; an unlisted durable store is a recovery-manifest failure.

## Backend reverse proxy and Managed PostgreSQL 17 contract

### Local nginx reverse proxy on the backend VM

Install [infra/hosting/nginx/leaderboard-backend.conf](../infra/hosting/nginx/leaderboard-backend.conf)
at `/etc/nginx/conf.d/leaderboard-backend.conf` with a root-only origin-secret
map at `/etc/leaderboard/nginx-origin-secret.conf` (mode `0600`, templated by
[nginx-origin-secret.conf.example](../infra/hosting/nginx/nginx-origin-secret.conf.example)):

- **TLS & edge authentication:** Terminates TLS 1.2/1.3 using a Cloudflare
  Origin CA certificate (`/etc/leaderboard/tls/origin-cert.pem` and
  `origin-key.pem`). Rejects any `:443` request missing or mismatching
  `X-Edge-Origin-Secret` with HTTP `403` before route matching, and strips
  `X-Edge-Origin-Secret` (`proxy_set_header X-Edge-Origin-Secret ""`) before
  forwarding to loopback so the shared secret never reaches Node.js logs.
  Enabling Cloudflare Authenticated Origin Pulls (mTLS) is a tracked
  pre-production hardening gate (`#42`) alongside `X-Edge-Origin-Secret`.
- **Route isolation to loopback listeners:**
  - `= /api/v1/updates` → `http://127.0.0.1:3001` (`GET` only, `proxy_buffering off`,
    `proxy_cache off`, `proxy_hide_header` dedup, `proxy_read_timeout 3600s`,
    `X-Accel-Buffering: no`, `Cache-Control: no-store`) so SSE frames stream
    unbuffered.
  - `= /api/v1` and `^~ /api/v1/` → `http://127.0.0.1:3001` (`GET`/`HEAD` only,
    `client_max_body_size 1k`, `proxy_buffering off`, `proxy_cache off`, no URI
    normalization/rewriting).
  - `^~ /controls/` → `http://127.0.0.1:3002` (`GET`/`POST` only,
    `client_max_body_size 1m`, `proxy_redirect off`, `proxy_buffering off`,
    `proxy_cache off`) preserving `Cookie` (`__Host-controls_session`,
    `__Host-controls_login`), `Set-Cookie`, `Origin`, `X-CSRF-Token`, and OAuth
    `302` `Location` headers verbatim.
  - `= /webhooks/github` → `http://127.0.0.1:3003` (`POST` only, rejects query
    strings with `404` and `Content-Encoding` with `415`, `client_max_body_size 1m`,
    `proxy_request_buffering off`, `proxy_buffering off`, `proxy_cache off`,
    `Connection: close`) forwarding the exact unmodified raw request bytes and
    `X-GitHub-Delivery`, `X-GitHub-Event`, `X-Hub-Signature-256`, and
    `Content-Type` headers.
  - Default `location / { return 404; }` rejects all other paths (including
    `/healthz`, which is probed locally on `http://127.0.0.1:3001/healthz` only).
- **Hardening:** `server_tokens off`, `merge_slashes off`, server-level
  `gzip off` (prevents BREACH on `/controls/session` CSRF tokens and preserves
  strong ETags on `/api/v1/*`), `keepalive_timeout 4s` on `public`/`controls`
  upstreams (strictly under Node's 5s `keepAliveTimeout` to prevent `POST`
  `502` races), `map_hash_bucket_size 128`, `large_client_header_buffers 4 64k`,
  RFC 9110 `Allow` + `Cache-Control: no-store` headers on `405` responses,
  PII-safe access logging (`$uri` only, never query strings, `Cookie`, or
  `X-Edge-Origin-Secret`), and restricted local retention (`0640 root:adm`,
  never shipped unredacted) for `error_log`.

### Managed PostgreSQL 17 isolation and limits

Provisioned per environment via
[infra/hosting/terraform/main.tf](../infra/hosting/terraform/main.tf):

- **Isolated VPC per environment:** Separate unpeered DigitalOcean VPCs for
  staging and production (distinct non-overlapping RFC 1918 CIDRs). Never share
  the regional default VPC across environments.
- **Database trusted sources:** `digitalocean_database_firewall` restricts
  cluster access strictly to that environment's single backend Droplet ID (plus
  any explicitly approved maintenance IPv4 CIDR during scheduled windows; never
  `0.0.0.0/0` or account-wide access).
- **Authenticated TLS (`verify-full`):** Every runtime and migration connection
  uses the private VPC database hostname with `sslmode=verify-full` and the
  provider CA bundle installed at `/etc/leaderboard/ca-certificate.crt`
  (`PGSSLROOTCERT=/etc/leaderboard/ca-certificate.crt`). Never disable TLS
  certificate or hostname verification.
- **Least-privilege roles & schemas:** Application tables live in dedicated
  `leaderboard_ingestion` and `leaderboard_pipeline` schemas (never `public`).
  Separate a non-superuser schema-owner/migrator role
  (`leaderboard_migrator_<env>`, used strictly during stopped-runtime VM
  migrations) from the non-superuser DML-only runtime role
  (`leaderboard_app_<env>`, zero DDL/`DROP`/`ALTER` rights at runtime), keeping
  managed admin (`doadmin`) and migrator credentials outside `runtime.env`.
- **Connection pool cap `<= 16`:** DigitalOcean's Basic `db-s-1vcpu-1gb` plan
  provides [22 available backend connections](https://docs.digitalocean.com/products/databases/postgresql/details/limits/).
  Cap combined application pool maxima at **`PG_POOL_MAX=16`** across all
  in-process components per environment, leaving 6 connections for migrations,
  backups, and emergency operator inspection. Never grant separate 16-connection
  pools to individual modules. The unified host runtime (issue #48) reads and
  enforces `PG_POOL_MAX`; the processes on `main` today do not read it, and the
  ingestion CLI uses a fixed pool of 4.
- **No autoscaling initially:** Leave horizontal standby/read-only nodes and
  automatic storage expansion disabled initially so cost stays bounded under
  the `$200/mo` ceiling. Starting 2026-10-15 for new accounts (extended to all
  accounts 2026-11-30), DigitalOcean Standard Edition clusters cannot exceed
  4 GiB or add standby/read-only nodes; growth or HA requires a separately
  reviewed edition and budget decision.

## Options considered

| Option | Fit and decision |
| --- | --- |
| GoDaddy cPanel static host alone | The [current website architecture](https://github.com/Pick-Your-AI/pick-your-ai-website/blob/5afc6a88ffafbb8ca7e411638009319dafc6f1e4/docs/ARCHITECTURE.md) runs Apache/PHP on cPanel with no Node.js 24 runtime and no PostgreSQL 17. It cannot run the stateful API, controls, or webhook ingestion services, but it cleanly hosts the static SPA (`apps/web/dist`) with zero incremental hosting spend. |
| **Hybrid GoDaddy cPanel static SPA + Cloudflare edge proxy Worker + DigitalOcean companion backend VM & Managed PostgreSQL 17** | **Selected (`hosting-topology/v2`).** Reuses the proven GoDaddy SSH/rsync static deploy workflow and Cloudflare Universal SSL on `pickyour.ai`, while isolating the single-instance Node.js 24 runtime (SQLite + checkpoints + loopback listeners) and Managed PostgreSQL 17 inside per-environment DigitalOcean VPCs protected by Cloud Firewall + TLS + `X-Edge-Origin-Secret`. Subject to the URI-ceiling ADR below before public cutover. |
| Direct DNS-only DigitalOcean nginx origin serving both static SPA and backend (`hosting-topology/v1` / Option b) | Retained as the explicit fallback in the URI-ceiling ADR below if the project owner decides to keep the full 48 KiB / 100-project worst-case URL contract without lowering it below Cloudflare's 32 KiB edge ceiling. |
| Separate multi-instance managed API and background workers | Useful only after durable cross-process coordination replaces synchronous local SQLite transactions and in-process checkpoint locks. Splitting the present services would violate reviewed storage invariants. |
| One paid Render application service plus managed PostgreSQL | Rejected: Render's automatic Cloudflare edge shares the 32 KiB URI constraint while also adding vendor-specific disk constraints without saving meaningful cost over a controllable DigitalOcean VM. |
| Periodically generated static-only prototype | Suitable only for explicitly periodic/synthetic demonstrations; cannot deliver signed webhook ingestion, authenticated contributor controls, or live updates. |

## Ingress must preserve the supported URL capacity

The accepted [public service](../apps/service/src/app.ts) admits request targets
up to **48 KiB**, with separate 16 KiB retained-header and 1,000-header limits.
The existing [native HTTP scope tests](../apps/service/test/public-scope-capacity.test.mjs)
exercise valid maximum-scope v2 and v3 board URLs of **40,667** and **40,767**
bytes at the reviewed commit. All three focused scope tests passed in an isolated
Node.js 24.19.0 build during the initial decision review. This is synthetic local
source evidence, not deployed-provider evidence.

Backend nginx is configured with
[`large_client_header_buffers 4 64k`](https://nginx.org/en/docs/http/ngx_http_core_module.html#large_client_header_buffers)
(since nginx's default 8 KiB buffer is insufficient) so the backend VM itself
never becomes the bottleneck regardless of whether Option (a) or Option (b)
below is selected. However, proxying `leaderboard.pickyour.ai` through
Cloudflare imposes Cloudflare's upstream 32 KiB URI ceiling, reconciled in the
ADR below.

## Addendum (2026-12-08): Cloudflare proxied split vs. 48 KiB URI ceiling (ADR)

Status: **Proposed contract reconciliation (pending owner decision before live cutover)**.
Neither `apps/service/src/app.ts` nor `apps/service/test/public-scope-capacity.test.mjs`
has been weakened by this addendum; the existing 48 KiB / 100-project test suite remains
enforced until an option below is explicitly approved.

### Context

The repository now includes:

- GoDaddy cPanel static web hosting (`deploy/.htaccess`, `scripts/deploy/remote-release.sh`,
  and `.github/workflows/deploy-static.yml`, documented in [DEPLOYMENT.md](DEPLOYMENT.md)),
  matching `pickyour.ai` and `voicedemo.pickyour.ai` on origin `107.180.118.46`,
- A same-origin Cloudflare edge proxy Worker ([edge-proxy/cloudflare.config.ts](../edge-proxy/cloudflare.config.ts),
  [edge-proxy/src/index.ts](../edge-proxy/src/index.ts)) mounted on the `pickyour.ai` zone for
  `leaderboard.pickyour.ai/api/v1*`, `leaderboard.pickyour.ai/controls/*`, and
  `leaderboard.pickyour.ai/webhooks/github`, forwarding matched requests to a private
  `BACKEND_ORIGIN` authenticated with `X-Edge-Origin-Secret`, and
- Companion backend VM + Managed PostgreSQL 17 IaC templates and nginx proxy config under
  [infra/hosting/README.md](../infra/hosting/README.md).

Splitting static traffic (GoDaddy origin) and dynamic backend routes (Cloudflare Worker ->
private Node.js backend) on the single `https://leaderboard.pickyour.ai` origin requires
`leaderboard.pickyour.ai` to be **proxied through Cloudflare** (orange cloud). Cloudflare's
edge enforces a documented **32 KiB (32,768-byte) URI ceiling** (`HTTP 414 URI Too Long`)
upstream of Workers, whereas `apps/service` currently enforces **48 KiB (49,152 bytes)** to
cover 100 simultaneous worst-case 128-character percent-encoded `project` IDs plus bounded
optional query fields.

### Measured byte budgets (verified 2026-12-08)

Measured directly against `packages/contracts` (`canonicalPublicScope` + `publicScopeParameters`)
and the upper-bound witness in [public-scope-capacity.test.mjs](../apps/service/test/public-scope-capacity.test.mjs):

| Scope / worst-case input | `project` count | Board URL (`/api/v1/boards`) | Upper-bound target (all optional params + 2,048 B cursor) | Fits Cloudflare 32 KiB (32,768 B)? |
| --- | ---: | ---: | ---: | --- |
| Current contract worst-case (128-char 3× encoded IDs) | 100 | 40,767 B (v3) / 40,667 B (v2) | 46,024 B | No (exceeds 32,768 B; returns edge 414) |
| Reduced contract worst-case (128-char 3× encoded IDs) | 64 | 26,835 B | 32,092 B | Marginal (676 B request-line margin) |
| Reduced contract worst-case (128-char 3× encoded IDs) | 60 | 25,287 B | 30,544 B | Yes (2,224 B margin below 32,768 B) |
| Reduced contract worst-case (128-char 3× encoded IDs) | 56 | 23,739 B | 28,996 B | Yes (3,772 B margin; fits a 30 KiB cap) |
| Realistic GitHub Project v2 IDs (`PVT_kwDO...`, 32 unencoded chars) | 100 | 3,793 B | 9,050 B | Yes (well under 32 KiB in normal use) |

### Options compared

| Dimension | Option (a): Lower contract ceiling to fit Cloudflare 32 KiB (GoDaddy + Cloudflare Worker split) | Option (b): Keep 48 KiB / 100-project contract (DNS-only direct nginx origin) |
| --- | --- | --- |
| DNS proxy mode | **Proxied** (`A` -> `107.180.118.46`, orange cloud) in `pickyour.ai` zone | **DNS-only** (grey cloud) `A` -> DigitalOcean Droplet IP running nginx (`large_client_header_buffers 4 64k`) |
| Static hosting | Reuses existing GoDaddy cPanel SSH/rsync pipeline (`deploy-static.yml`) | Served directly from Droplet nginx alongside the single Node.js 24 runtime |
| Backend routing | Cloudflare Worker (`pickyour-leaderboard-edge`) routes `/api/v1*`, `/controls/*`, `/webhooks/github` to private `BACKEND_ORIGIN` with `X-Edge-Origin-Secret` | nginx routes static assets and loopback listeners on the same host (no extra edge hop) |
| TLS & DDoS edge | Cloudflare Universal SSL (`*.pickyour.ai`) + Cloudflare L7 DDoS/WAF + cPanel AutoSSL (Full strict) | Direct ACME/Let's Encrypt on nginx + DigitalOcean L3/L4 DDoS protection only |
| Worst-case URI ceiling | **30 KiB (30,720 B) or 32 KiB (32,768 B)** with max **56–60** simultaneous `project` IDs (3.3×–3.5× the 17 Pick-Your-AI GitHub Projects observed on 2026-12-08) | **48 KiB (49,152 B)** with up to **100** simultaneous worst-case percent-encoded `project` IDs |
| Required code/test changes if chosen | **Requires explicit approval first:** update project limit in `packages/contracts`, `requestTargetByteLimit` in `apps/service/src/app.ts`, preview cap in `apps/web/vite.config.ts`, and capacity assertions in `apps/service/test/public-scope-capacity.test.mjs` + web/contract tests | No contract/test weakening; retire or hold GoDaddy static + Cloudflare edge-proxy deployment in favor of direct nginx hosting |

### Decision rule before production cutover

1. **Before backend launch (static-only or staged behind Cloudflare):** keep the GoDaddy +
   Cloudflare proxied topology ready with `edge-proxy/` and `infra/hosting/` tested and
   `apps/service` tests unchanged until the project owner explicitly approves Option (a) or
   Option (b).
2. **If Option (a) is approved:** land a dedicated, reviewed contract PR lowering the
   simultaneous `project` ceiling to **60** (or **56** with a 30 KiB service target cap) and
   updating `apps/service/src/app.ts`, `packages/contracts`, `apps/web/vite.config.ts`, and
   `apps/service/test/public-scope-capacity.test.mjs` together, then verify live maximum-scope
   requests through Cloudflare edge without triggering HTTP 414.
3. **If Option (b) is approved:** switch `leaderboard.pickyour.ai` to DNS-only pointing at
   the nginx Droplet (`large_client_header_buffers 4 64k`), serve built `apps/web/dist` directly
   from nginx, and validate live 40,767-byte maximum-scope URLs over HTTP/1.1 and HTTP/2.

## Public routes, network and secrets

Expose only Cloudflare edge (`leaderboard.pickyour.ai`) to public browsers and
GitHub webhooks, and restrict the backend VM's `:443` listener strictly to
Cloudflare edge IP ranges plus `X-Edge-Origin-Secret` validation. Bind all
three Node.js listeners (`public`, `controls`, `webhook`) to `127.0.0.1` only.
Preserve request methods, raw signed webhook bytes, `__Host-*` cookies, `Origin`
and CSRF checks, OAuth `302` redirects, and unbuffered SSE streaming. Leave
dynamic API, control, and webhook responses out of shared static/CDN caches.
Test actual staging SSE, webhook signature verification, OAuth callback, and
unauthorized-direct-origin rejection (`403`/firewall drop) before release.

Use the same region's private VPC database hostname, authenticated TLS
(`sslmode=verify-full` + supplied CA bundle), and distinct least-privilege
database credentials per environment. Follow DigitalOcean's
[PostgreSQL security guidance](https://docs.digitalocean.com/products/databases/postgresql/how-to/secure/)
and never disable certificate or hostname verification. Cloud Firewalls protect
the VMs only; they do not apply to managed databases. Managed PostgreSQL trusted
sources (`digitalocean_database_firewall`) are what restrict database access to
the exact environment's Droplet ID. Use explicit separate, unpeered
[VPC networks](https://docs.digitalocean.com/products/networking/vpc/details/features/),
not a shared regional default, and verify staging cannot reach production's
private stores. Environment names alone provide no isolation. Tokens,
`EDGE_ORIGIN_SECRET`, private host configuration, and webhook secrets belong
only in runtime secret storage (`/etc/leaderboard/` on the VM and encrypted
Cloudflare Worker secrets); no `VITE_*` value or frontend artifact may contain
them.

The original `contributors.pickyour.ai` candidate would provide the same separate
service boundary, but the project owner's [recorded domain selection](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/25#issuecomment-6242980289)
chooses `leaderboard.pickyour.ai`. Do not introduce an additional active alias or
change that selected origin through this infrastructure decision.

The existing website's `/contributors` integration should be an ordinary link or
redirect to the selected origin after public readback. It does not move the
website's backend, introduce shared authentication, or appoint the Apple/Android
apps as collectors. Those applications can consume approved public links under
[#132](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/132).

## Cost model and operating ceiling

Use **USD 200.00 per month** as the all-in engineering planning ceiling across
staging and production combined, covering static hosting increment, backend VMs,
Managed PostgreSQL 17, backups, Cloudflare Worker usage, monitoring, restore
overlap, and taxes. This ceiling governs the engineering design; it is **not** a
payment authorization, vendor hard cap, or purchased plan. The actual billing
owner must accept a current account-specific quote before provisioning.

The DigitalOcean [Droplet pricing](https://www.digitalocean.com/pricing/droplets)
and [managed-database pricing](https://www.digitalocean.com/pricing/managed-databases)
(checked 2026-10-19) plus existing GoDaddy/Cloudflare zone baseline support the
full-month planning allocations below:

| Item | Environment scope and rate | Monthly allowance |
| --- | --- | ---: |
| Static SPA hosting (GoDaddy cPanel) | Existing org-paid cPanel account (`107.180.118.46`, shared with `pickyour.ai` and `voicedemo.pickyour.ai`; `~/public_html/leaderboard.pickyour.ai`) | $0.00 _(incremental)_ |
| Backend application VMs and local SSD | Two DigitalOcean Basic Regular 2 vCPU / 4 GiB / 80 GiB Droplets (1 staging + 1 production) at $24.00 | $48.00 |
| Managed PostgreSQL 17 compute & minimum storage | Two Standard Basic Regular 1 vCPU / 1 GiB / 10 GiB clusters (1 staging + 1 production, autoscaling disabled) at $15.15 | $30.30 |
| **Incremental compute and database subtotal** | | **$78.30** |
| Daily VM system-image backups | [Basic daily rate](https://docs.digitalocean.com/products/backups/details/pricing/): 30% of the $48.00 Droplet charge | $14.40 |
| Independent encrypted application exports | Planning allowance (`infra/recovery/backup.mjs`); off-host encrypted storage provider and retention quote still required | $20.00 |
| Cloudflare `pickyour.ai` zone + `edge-proxy` Worker | Free plan covers zone DNS/TLS + 100k Worker requests/day ($0.00); budget Workers Paid ($5.00/mo) if production API/SSE traffic exceeds Free quota | $0.00–$5.00 |
| **Total planned monthly allocation** | Compute, Managed PostgreSQL 17, backups, encrypted exports, and edge routing | **$112.70–$117.70** |
| **Remaining headroom under $200.00 ceiling** | Egress/usage variance, monitoring, taxes, restore overlap, and contingency | **$82.30–$87.30** |

The selected Managed PostgreSQL 17 price is the minimum 10 GiB configuration;
additional storage is $0.215/GiB-month in 10 GiB increments. These are initial
planning allocations, not demonstrated production load capacity or a highly
available installation. The [database limits](https://docs.digitalocean.com/products/databases/postgresql/details/limits/)
give this plan **22 available backend connections**; cap combined application
pool maxima at **16 per environment** (`PG_POOL_MAX=16`), leaving 6 connections
for maintenance and operator access. If `leaderboard.pickyour.ai` were ever
moved off the existing shared GoDaddy cPanel account, replacement static hosting
would need to be budgeted explicitly. The independent-export $20.00 line is an
engineering allowance, not a verified vendor rate or purchased storage bucket.

Keep horizontal and storage autoscaling disabled initially. Configure billing
forecast reviews and alert thresholds at **$150.00/mo** (75% warning review) and
**$180.00/mo** (90% escalation review) under the **$200.00/mo** monthly ceiling.
These are required pre-provisioning operator controls, not currently installed
alerts or a provider-enforced hard cap. Exceeding the ceiling requires a revised
reviewed budget allocation; cost limits must never trigger deletion of
acknowledged data.

## Deployment, drain and recovery requirements

Deploy only a selected reviewed commit or immutable release artifact, with
automatic backend production deployments disabled until the release receipt
enables them. The static frontend is the exception: it publishes each checked
`main` build as a pre-launch preview ([runbook](DEPLOYMENT.md)). Backend
provisioning, OS/nginx/systemd hardening, and release rollout follow
[infra/hosting/README.md](../infra/hosting/README.md). Build with the
repository's pinned lockfile/toolchain and zero service secrets. Test the edge
proxy, local nginx, and protected host in staging, including `X-Edge-Origin-Secret`
mismatch rejection, authorization loss, source pauses, listener failure,
disk-full behavior, and rollback. Keep the [release policy](release-decision.md)
and full enabled-capability manifest in force.

The accepted operator must maintain the VM's supported OS, nginx, Cloudflare
Origin CA renewal, admin SSH access restrictions, and single-runtime systemd
supervision. Set and record an explicit finite service-stop deadline (starting
from `TimeoutStopSec=90s` in
[leaderboard-runtime.service](../infra/hosting/systemd/leaderboard-runtime.service)
and tuning against measured drain evidence). The current worker waits for its
in-flight batch before closing resources; a page-count bound is not a duration
bound. Demonstrate admission stop, bounded drain, and crash-safe restart at the
chosen forced-termination boundary before release. Never close SQLite or SQL
pools beneath active work to manufacture a successful drain.

Run storage migrations only after a verified drain and coordinated backup, under
the required migration locks and before starting source work. SQLite migrations
must run on the owning VM with `/var/lib/leaderboard/controls/` mounted locally,
never on a separate CI runner. Preserve historical migration checksums and the
[scope-storage protocol](pipeline-scope-storage.md). Reverting an application
artifact under `/opt/leaderboard/` does not reverse a database migration.

Use a coordinated PostgreSQL/SQLite/checkpoint backup manifest recording source,
schema, policy, watermark, control revision, and current retirement-authority
identities. Obtain an application-consistent SQLite copy using a supported
[SQLite backup operation](https://www.sqlite.org/backup.html), encrypt exports
using [infra/recovery/backup.mjs](../infra/recovery/backup.mjs), and retain
them outside the application VM with tested key recovery. Do not treat an
arbitrary live file copy or a DigitalOcean Droplet disk snapshot as a verified
application backup. Preserve suppression, correction, and retention state when
restoring the stores; a newer source watermark cannot authorize stale controls
or retirement authority. Start restored readers and collection in a denied state
until the complete restored manifest and current source authority are reconciled.

DigitalOcean's [PostgreSQL restoration](https://docs.digitalocean.com/products/databases/postgresql/how-to/restore-from-backups/)
creates a new cluster and retains seven days of recovery history; deleting the
original cluster also deletes its provider backups. Budget restore overlap and
keep independently retained encrypted exports. Managed SQL recovery and VM
images cover different boundaries. Neither alone proves the proposed four-hour
RTO or the [release policy's recovery-point objective](release-decision.md#recovery-time-and-recoverable-data):
at most 24 hours of acknowledged public source observations unrecovered after
reconciliation. Privacy, consent, correction, revocation, and deletion state
remain outside that loss allowance. The independent encrypted recovery tests and
a deployed coordinated restore drill retain separate evidence under
[#103](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/103).

## Actual ownership and issue #25 sign-off

Engineering selection and provisioning templates are recorded by this decision's
reviewed merge. The current record contains **no named, accepted production
operator, billing custodian, or live backend deployment**. Existing issue
assignees, organization roles, and Project fields are not changed or treated as
operating commitments. Before provisioning paid backend resources or enabling
live traffic, issue [#25](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/25)
must record attributable sign-off in every row below:

| Duty | Required attributable record | Issue #25 owner | Sign-off status | Acceptance evidence |
| --- | --- | --- | --- | --- |
| Service operation (VM, nginx, systemd, GoDaddy static) | Primary and backup responder, alert destination, maintenance/drain procedure, Origin CA rotation, and demonstrated recovery access | Unassigned | Pending | Link to accepted responder roster & staging drain/restore drill (`#102`, `#103`) |
| Billing & budget custodian | DigitalOcean & Cloudflare account owner, current account-specific quote, `$200.00/mo` ceiling acceptance, `$150` / `$180` alert installation, and escalation destination | Unassigned | Pending | Link to verified quote & installed billing alerts on `#25` |
| Secrets & source activation | Custody of `EDGE_ORIGIN_SECRET`, Managed PostgreSQL credentials, GitHub App/OAuth/webhook keys, rotation/revocation runbook, approved immutable source IDs, and capability receipts | Unassigned | Pending | Link to secret-manager custody record & source capability receipts (`#42`) |
| URI-ceiling ADR selection (Option a vs. Option b) | Explicit owner approval choosing either Option (a) (`56–60` project ceiling under Cloudflare 32 KiB) or Option (b) (DNS-only direct nginx origin for 48 KiB) | Unassigned | Pending | Link to reviewed ADR decision comment & matching contract PR (if Option a) |
| Release decision & cutover | Reviewed commit/artifact SHA, actual staging & production resource IDs, passed enabled-capability gates, rollback target, and independent anonymous DNS/TLS/API/SSE/webhook readback | Unassigned | Pending | Link to completed staging (`#130`) & public launch (`#131`) release receipts |

Consequently [#25](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/25)
remains **open** for actual-owner acceptance, billing sign-off, and URI-ceiling
ADR selection. Backend provisioning
[#48](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/48),
hardening [#42](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/42),
operating evidence [#102](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/102),
coordinated recovery [#103](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/103),
staging acceptance [#130](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/130),
and public launch [#131](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/131)
remain their existing work packages. This decision adds no backend cloud
purchase, source grant, synthetic production data, live-backend claim, accepted
SLA, or paid external coding task.
