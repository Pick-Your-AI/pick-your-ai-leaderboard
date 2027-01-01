# Deploying `leaderboard.pickyour.ai` (Static Frontend on GoDaddy)

**Branded copies:** [PDF, Word and web page](https://github.com/Pick-Your-AI/Knowledge-Base/tree/main/documents/operations/leaderboard-deployment)

Static web hosting and zero-downtime SSH/rsync release runbook for the Pick Your AI Leaderboard frontend at **`https://leaderboard.pickyour.ai`**.

> [!NOTE]
> Committing this deployment configuration, release manager, and workflow does **not** establish backend service activation, or public launch acceptance. Per [hosting-architecture.md](hosting-architecture.md) and [release-decision.md](release-decision.md), the static frontend publishes automatically from `main` as a pre-launch preview; backend deploys and public launch still wait for launch acceptance ([#131](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/131)).

## Architecture

```
Browser (https://leaderboard.pickyour.ai)
  │
  ▼
Cloudflare Edge (zone: pickyour.ai · SSL: Full (strict))
  │
  ├── /* (static SPA & metadata) ──► GoDaddy cPanel Origin (107.180.118.46)
  │                                  ~/public_html/leaderboard.pickyour.ai/
  │                                  (index.html, .htaccess, version.json,
  │                                   program-directory.json, hashed /assets/*)
  │
  └── /api/v1*, /controls/*,        ► Cloudflare edge proxy Worker (`edge-proxy/`,
      /webhooks/github                `pickyour-leaderboard-edge`) -> private backend
                                      origin (`BACKEND_ORIGIN` + `X-Edge-Origin-Secret`;
                                      GoDaddy returns 404 if hit directly)
```

> [!IMPORTANT]
> The edge proxy Worker only adds `X-Edge-Origin-Secret`. Nothing on `main` verifies that header yet, and `/controls/*` is served by `apps/controls`, which no backend proxy routes to yet. The verifier and routing arrive with the backend hosting change ([#578](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/pull/578)). Until that backend is deployed, the Worker is not a security boundary and must not be deployed; see [edge-proxy/README.md](../edge-proxy/README.md#what-the-backend-must-provide).

### Origin constraints & isolation

- **No Node.js runtime on GoDaddy:** The shared cPanel host (`ofufzq652wn5` @ `107.180.118.46`) runs Apache (`mod_rewrite`, `mod_headers`, `mod_expires`, `mod_deflate`) with PHP/Python and CloudLinux CageFS (no `/dev/fd` process substitution). It serves **only** the built static SPA (`apps/web/dist`).
- **Strict docroot & release isolation:** `scripts/deploy/remote-release.sh` is hard-railed to `leaderboard.pickyour.ai` and refuses to touch any sibling site hosted on the same GoDaddy account:

| Site | Live Docroot | Release History |
| --- | --- | --- |
| `pickyour.ai` | `~/public_html/pickyour.ai` | `~/pickyour-releases` |
| `voicedemo.pickyour.ai` | `~/public_html/voicedemo.pickyour.ai` | `~/voicedemo-releases` |
| **`leaderboard.pickyour.ai`** | **`~/public_html/leaderboard.pickyour.ai`** | **`~/leaderboard-releases`** |

- **Backend route safety:** `deploy/.htaccess` explicitly returns HTTP `404` for `/api/*`, `/controls/*`, and `/webhooks/*` if any request reaches GoDaddy directly bypassing Cloudflare edge routing — it never falls back to `index.html` for API, contributor-control, or signed webhook paths.
- **Composed Content-Security-Policy:** `apps/web/vite.config.ts` and `apps/web/security-policy.ts` bake the full `<meta http-equiv="Content-Security-Policy">` (including `connect-src 'self'` for default `VITE_PUBLIC_API_BASE=/api/v1`) directly into `index.html`, default `VITE_PUBLIC_CONTROLS_BASE=/controls`, reject `VITE_UI_MODE=prototype` and any unexpected `VITE_*` variables before emitting files, and gate `<meta name="robots" content="noindex" />` via `VITE_ALLOW_INDEXING=0|1` (default `0`, keeping `noindex` for dev, staging, and pre-launch builds). `deploy/.htaccess` sends **only** the header-only `Content-Security-Policy: frame-ancestors 'none'` so it composes with the embedded meta CSP without introducing a conflicting `connect-src`, alongside `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Strict-Transport-Security: max-age=31536000`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, and `Header unset X-Powered-By`.
- **Program directory scope:** `apps/web/public/program-directory.json` remains pinned to the reviewed `2026-10-18` organization inventory (`programs/2026-10-18`); see [program-directory.md](program-directory.md#current-scope-audit-checked-2026-12-08) for the pre-launch inventory refresh checklist.
- **Caching policy:** Content-hashed `/assets/*` HTTP `200` responses are served with `Cache-Control: public, max-age=31536000, immutable` (non-`200` error responses under `/assets/*` are never cached immutably). `index.html`, `version.json`, `program-directory.json`, and all SPA client routes (`/leaderboards/*`, `/contributors/*`, `/contributions/*`, `/activity`, `/methodology/*`, `/coverage`, `/corrections`, `/account`, `/admin`, `/live`, `/start`, `/programs/*`, `/projects/*`, `/prototype`) are served with `Cache-Control: no-cache, must-revalidate`.

---

## One-time setup

### 1. GoDaddy cPanel (origin docroot + AutoSSL)

In GoDaddy cPanel (`ofufzq652wn5` @ `107.180.118.46`):

1. Open **Domains → Create A New Domain**.
2. Set the domain name to **`leaderboard.pickyour.ai`**.
3. **Uncheck "Share document root"** and set the document root under the `ofufzq652wn5` cPanel home directory (`$HOME`) to:
   `public_html/leaderboard.pickyour.ai` (full path `$HOME/public_html/leaderboard.pickyour.ai`, i.e., `~/public_html/leaderboard.pickyour.ai` for SSH user `ofufzq652wn5`).
4. Confirm the directory exists and has `755` (`drwxr-xr-x`) permissions over SSH:
   ```sh
   chmod 755 ~/public_html/leaderboard.pickyour.ai
   ls -ld ~/public_html/leaderboard.pickyour.ai
   ```
5. Once the Cloudflare DNS record (Step 2) resolves, open **SSL/TLS Status → Run AutoSSL** in cPanel so Let's Encrypt issues a valid origin TLS certificate for `leaderboard.pickyour.ai` (required because the Cloudflare `pickyour.ai` zone uses **Full (strict)** SSL).
   - `deploy/.htaccess` leaves `/.well-known/` and `/cgi-bin/` completely untouched and blocks all other dotfiles (`403`).
   - `scripts/deploy/remote-release.sh` excludes `.well-known` and `cgi-bin` from `rsync` and backups, and verifies any pre-existing preserved paths remain intact after every `activate` and `restore`.

### 2. Cloudflare DNS (`pickyour.ai` zone)

Create a proxied `A` record for `leaderboard` in Cloudflare (`pickyour.ai` zone, SSL mode **Full (strict)**):

| Name | Type | Content | Proxy |
| --- | --- | --- | --- |
| `leaderboard` | `A` | `107.180.118.46` | Proxied (orange cloud) |

With the workspace `cf` CLI (authenticated via `cf auth login` or a scoped `CLOUDFLARE_API_TOKEN`):

```sh
.codex/cloudflare-cli/cf dns records create -z pickyour.ai \
  --body '{"type":"A","name":"leaderboard","content":"107.180.118.46","proxied":true}'
```

Cloudflare Universal SSL covers `*.pickyour.ai`. Leave zone SSL mode on **Full (strict)**. If you also want `https://www.leaderboard.pickyour.ai` to redirect at the edge, ensure a certificate/record covers `www.leaderboard.pickyour.ai`; `deploy/.htaccess` redirects `www.leaderboard.pickyour.ai` → `https://leaderboard.pickyour.ai` (`301`) on the origin as well.

> [!IMPORTANT]
> **URL-capacity and shared-origin boundaries:** Cloudflare's edge caps request URIs at 32 KiB (32,768 bytes) and GoDaddy shared Apache defaults to an 8 KiB `LimitRequestLine`, which applies to SPA deep-link query strings as well as `/api/*`. Consequently, GoDaddy + Cloudflare serves standard-scope static UI only and does **not** satisfy the 48 KiB maximum-scope URL capacity gate in [hosting-architecture.md](hosting-architecture.md#addendum-2026-12-08-cloudflare-proxied-split-vs-48-kib-uri-ceiling-adr) without an explicit contract decision before full public launch (`#131`). Additionally, although Apache `.htaccess` can reject non-Cloudflare IPs via `CONN_REMOTE_ADDR`, shared cPanel hosting terminates TCP/TLS directly on port 80/443 without a network firewall, so never rely on Cloudflare Access alone to keep static frontend assets confidential.

### 3. GitHub Actions `production` environment

In `Pick-Your-AI/pick-your-ai-leaderboard` → **Settings → Environments → `production`** (deployment branch policy: `main` only):

#### Environment secrets (`production`)

| Name | Purpose |
| --- | --- |
| `GODADDY_SSH_PRIVATE_KEY` | Deploy SSH private key authorized for `ofufzq652wn5@107.180.118.46` |
| `GODADDY_SSH_KNOWN_HOSTS` | Pinned `known_hosts` entries for `107.180.118.46` |
| `CF_ACCESS_CLIENT_ID` | _(Optional)_ Cloudflare Access Service Token Client ID if pre-launch Access gating is enabled |
| `CF_ACCESS_CLIENT_SECRET` | _(Optional)_ Cloudflare Access Service Token Client Secret if pre-launch Access gating is enabled |

#### Environment variables (`production`)

| Name | Value |
| --- | --- |
| `PRODUCTION_URL` | `https://leaderboard.pickyour.ai` |
| `GODADDY_HOST` | `107.180.118.46` |
| `GODADDY_PORT` | `22` |
| `GODADDY_USERNAME` | `ofufzq652wn5` |

#### Repository variable (repository level, not inside `production`)

Because job-level `if:` expressions evaluate before entering the `production` environment, configure `DEPLOY_DISPATCHERS` under **Settings → Secrets and variables → Actions → Variables (Repository variables)** without spaces around commas:

| Name | Value |
| --- | --- |
| `DEPLOY_DISPATCHERS` | Comma-separated GitHub logins authorized to trigger manual deploys and rollbacks (e.g., `CompleteDotTech`) |

---

## Deploying & Rolling Back

### Checked build pipeline

1. Pushing to `main` runs **Runtime scaffold checks** (`.github/workflows/runtime-ci.yml`).
2. On success, **Prepare checked site build** (`.github/workflows/prepare-site.yml`) checks out the exact passing `head_sha`, builds `apps/web/dist` (including `.htaccess`, `version.json`, `program-directory.json`, `index.html`, and hashed `assets/*`), seals every file's byte count and SHA-256 into `build-provenance.json`, and retains the immutable artifact `site-build-<sha>-<runtime_run_id>-<attempt>-<prepare_run_id>-<attempt>` for 7 days.
3. When that build succeeds, **Deploy static site (GoDaddy)** (`.github/workflows/deploy-static.yml`) publishes it automatically, using the same provenance checks, live verification and automatic restore as a manual deploy. It skips a build that is not newer than the live release.

> [!NOTE]
> After a rollback, the next merge to `main` publishes again. To hold a rollback, disable the deploy workflow until the fix is merged.

### Manual deployment (`deploy-static.yml`)

To deploy a specific checked build candidate:

1. Locate the successful **Prepare checked site build** workflow run for the target `main` commit and note its **Run ID** (`prepare_run_id`) and full 40-character commit SHA (`source_sha`).
2. Open **Actions → Deploy static site (GoDaddy) → Run workflow** on `main` and supply:
   - `source_sha`: full 40-character lowercase commit SHA
   - `prepare_run_id`: numeric workflow run ID of that `Prepare checked site build` run
   - `artifact_name`: _(optional)_ exact `site-build-...` artifact name if disambiguation is needed
3. The workflow performs:
   1. Run verification (`prepare-site.yml`, completed, success, same repository) and unique artifact resolution.
   2. Strict offline provenance verification via `scripts/deploy/verify-provenance.py` (exact 1:1 file manifest, SHA-256 and byte-length verification, embedded meta CSP check, `.htaccess` header-only CSP and backend `404` checks, `version.json` SHA match, and `program-directory.json` schema check).
   3. Staged SSH/rsync upload to `~/leaderboard-releases/.incoming-<sha>` → staging-validated `finalize` (preserving any live same-SHA build for rollback) → on-host `validate` → `activate` (with `flock` locking, pre-activation docroot backup in `~/leaderboard-releases/backups/`, and `.well-known`/`cgi-bin` preservation).
   4. Live HTTPS verification via `scripts/deploy/verify-live.sh` (checking `version.json` SHA, security headers, embedded meta CSP, immutable `/assets/*`, `program-directory.json`, SPA deep links, missing-asset `404`, dotfile blocking, backend non-SPA/`404` isolation, and canonical redirects).
   5. **Automatic restore** (`remote-release.sh restore`) if activation or live verification fails, returning `~/public_html/leaderboard.pickyour.ai` to the previously active release (or pre-deploy empty state if it was the first deploy) while preserving `.well-known` and `cgi-bin`.
   6. `remote-release.sh prune 5` on success, keeping the 5 newest releases plus `current`, `previous`, and `restore` targets.

### Rolling back

- **Via GitHub Actions:** Run **Actions → Deploy static site (GoDaddy) → Run workflow** on `main` with `rollback_to=<full 40-char sha>` (leaving `source_sha`, `prepare_run_id`, and `artifact_name` empty). The workflow validates the retained release in `~/leaderboard-releases/<sha>`, activates it, runs `verify-live.sh`, and auto-restores if verification fails.
- **Directly over SSH (emergency):**
  ```sh
  ssh pyai-leaderboard 'bash -s' -- status < scripts/deploy/remote-release.sh
  ssh pyai-leaderboard 'bash -s' -- activate <40-char-sha> < scripts/deploy/remote-release.sh
  # or revert the most recent activation:
  ssh pyai-leaderboard 'bash -s' -- restore < scripts/deploy/remote-release.sh
  ```

---

## Local Verification

```sh
# Build all workspaces (produces apps/web/dist with .htaccess, version.json, program-directory.json, assets/*)
npm run build

# Format check + TypeScript typecheck
npm run typecheck

# Full Node test suite (includes security-policy, security-build, and static-release mock docroot tests)
npm test

# Shell script syntax checks
bash -n scripts/deploy/remote-release.sh scripts/deploy/setup-ssh.sh scripts/deploy/verify-live.sh

# Plan, documentation, and Python workflow/provenance contract tests
python3 scripts/validate_plan.py
python3 scripts/render_docs.py --check
python3 -m unittest discover -s tests -v
```
