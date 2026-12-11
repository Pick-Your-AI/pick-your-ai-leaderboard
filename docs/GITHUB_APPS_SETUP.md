# GitHub Applications Setup, Permissions & Canary Runbook

Registration manifests, least-privilege permission matrices, secret-management
procedures, and executable canary verification steps for the two separate GitHub
applications required by **`https://leaderboard.pickyour.ai`** (tracked under
issues [#41](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/41),
[#44](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/44),
[#50](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/50), and
[#53](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/53)).

> [!CAUTION]
> **Strict application isolation & non-reuse policy:**
> 1. **NEVER reuse** the Discord bridge GitHub App (`6066864`) or Discord
>    Sign-in OAuth App (`Ov23liCQBvpEFQBbqsfZ`) from
>    `pick-your-ai-discord-github-bridge`. Both `scripts/build-source-inventory.mjs`
>    and `scripts/run-source-canary.mjs` fail closed if either ID is supplied.
> 2. **Collection credentials and browser OAuth credentials MUST remain strictly
>    separate** ([PUBLIC_TARGET.md](PUBLIC_TARGET.md),
>    [apps/controls/src/github.mjs](../apps/controls/src/github.mjs)). The
>    collection App never authenticates browser users, and the browser OAuth App
>    never receives repository or organization scopes.
> 3. **Separate staging and production registrations:** Register dedicated
>    staging Apps (`https://staging.leaderboard.pickyour.ai`) and production Apps
>    (`https://leaderboard.pickyour.ai`) with distinct private keys, webhook
>    secrets, and OAuth client secrets.
> 4. **Zero live claims:** Committing this runbook and helper scripts does not
>    register an App, install it on `Pick-Your-AI`, authorize a source, or close
>    issues `#41`, `#44`, `#50`, or `#53`.

---

## App 1 — Read-Only Collection GitHub App ("Pick Your AI Leaderboard Collector")

Create a new GitHub App owned by the **`Pick-Your-AI`** organization (Settings →
Developer settings → GitHub Apps → **New GitHub App**).

### 1.1 Basic registration manifest

| Setting | Production value | Staging value |
| --- | --- | --- |
| GitHub App name | `Pick Your AI Leaderboard Collector` | `Pick Your AI Leaderboard Collector (Staging)` |
| Homepage URL | `https://leaderboard.pickyour.ai` | `https://staging.leaderboard.pickyour.ai` |
| Identifying and authorizing users (Callback URL) | _Leave blank_ (collection App performs no user OAuth) | _Leave blank_ |
| Request user authorization (OAuth) during installation | **Unchecked** | **Unchecked** |
| Enable Device Flow | **Unchecked** | **Unchecked** |
| Webhook → Active | **Checked** | **Checked** |
| Webhook URL | `https://leaderboard.pickyour.ai/webhooks/github` | `https://staging.leaderboard.pickyour.ai/webhooks/github` |
| Webhook secret | Fresh `>= 32`-char CSPRNG hex (`openssl rand -hex 32`), stored as `GITHUB_WEBHOOK_SECRET` (also named `INGESTION_WEBHOOK_SECRET` in `packages/ingestion/src/cli.ts`) | Distinct fresh `>= 32`-char CSPRNG hex |
| SSL verification | **Enable SSL verification** | **Enable SSL verification** |
| Where can this GitHub App be installed? | **Only on this account** (`Pick-Your-AI`) | **Only on this account** (`Pick-Your-AI`) |

### 1.2 Least-privilege permission matrix

Configure **strictly read-only** permissions aligned with
[INGESTION.md](INGESTION.md#permissions-and-installation):

| Scope | Permission | Access level | Purpose |
| --- | --- | --- | --- |
| Repository | **Metadata** | **Read-only** _(automatic)_ | Repository identity, visibility (`private === false`), default branch, labels taxonomy |
| Repository | **Contents** | **Read-only** | Commits, tree/diff evidence, release metadata |
| Repository | **Issues** | **Read-only** | Issues, labels, comments, triage, timeline/issue events, sub-issues & dependencies |
| Repository | **Pull requests** | **Read-only** | Pull requests, reviews, files, and review threads |
| Organization | **Projects** | **Read-only** | Explicitly onboarded public `Pick-Your-AI` Projects v2 metadata and fields |

#### Optional / deferred read-only permissions (leave `No access` initially)

Enable only after a separate capability and governance review:
- Repository **Discussions** (Read-only) — only if/when Discussions recognition is explicitly enrolled
- Repository **Actions**, **Checks**, **Commit statuses**, **Deployments** (Read-only) — only if approved CI/deployment context metrics are enabled

#### Explicitly excluded permissions (MUST remain `No access`)

- **Any `Read & write` or `Admin` permission on any resource** (this service never edits upstream GitHub issues, labels, assignees, PRs, or Project fields)
- Repository **Administration**
- Repository **Contents (Write)**, **Issues (Write)**, **Pull requests (Write)**
- Organization **Members**
- Repository/Organization **Secrets** (Actions/Codespaces/Dependabot)
- Repository **Security events** / Dependabot alerts / Secret scanning / Vulnerability alerts
- Organization **Webhooks** management

### 1.3 Webhook event subscriptions

Aligned with [INGESTION.md](INGESTION.md#subscription-candidates) and
[packages/ingestion/src/webhook.ts](../packages/ingestion/src/webhook.ts):

| Category | Events | Current runtime handling |
| --- | --- | --- |
| Core intake (implemented in `packages/ingestion/src/webhook.ts`) | `issues`, `pull_request` | Admitted when signed, public, allowlisted (`opened`, `closed`, `reopened`, `edited`); private/unknown visibility rejected |
| Installation & visibility lifecycle (implemented in `packages/ingestion/src/webhook.ts` + `apps/pipeline/src/runtime.mjs`) | `installation`, `installation_repositories`, `repository` | Handled live (`HTTP 202`): revokes/suppresses repository access fail-closed on installation removal, repository uninstallation, deletion, or privatization |
| Approved enrichment / reconciliation candidates | `push`, `pull_request_review`, `pull_request_review_comment`, `pull_request_review_thread`, `issue_comment`, `label`, `milestone`, `sub_issues`, `issue_dependencies`, `issue_relates_to`, `projects_v2`, `projects_v2_item`, `projects_v2_status_update`, `release` | Enable only alongside reviewed normalization & canary capability receipts (keep `discussion`, `check_run`, `check_suite`, `workflow_run`, `deployment` unchecked unless separately approved) |

> [!NOTE]
> `packages/ingestion/src/webhook.ts` enforces default-deny event filtering: core
> `issues`/`pull_request` events and lifecycle `installation`/`installation_repositories`/`repository`
> events are admitted (`HTTP 202`), while any subscribed event outside implemented
> handlers is rejected with HTTP `422` without retaining payload bodies. Never broaden
> intake handlers without corresponding minimization and capability tests.

### 1.4 Repository installation scope ("Only select repositories")

1. Generate one RS256 private key PEM in the App settings (**Private keys → Generate a private key**), store it immediately in the approved secret manager, and delete the local download.
2. Open **Install App** on `Pick-Your-AI` and select **Only select repositories** — **NEVER** select "All repositories".
3. Select **only** explicitly approved **public** `Pick-Your-AI` repositories (beginning with a single approved canary repository for `#45` / `#50` before adding further public repositories).
4. Record the numeric **App ID** and **Installation ID** in the environment's secret manager and reviewed host configuration (`infra/host/host-config.mjs`).

### 1.5 Zero-downtime webhook secret rotation (2 concurrent secrets)

Both [packages/ingestion/src/webhook.ts](../packages/ingestion/src/webhook.ts)
and [infra/host/host-config.mjs](../infra/host/host-config.mjs) support one
current and one optional previous webhook secret (`GITHUB_WEBHOOK_SECRET` and
`GITHUB_WEBHOOK_SECRET_PREVIOUS`, each `>= 32` characters, distinct; mapped to
`INGESTION_WEBHOOK_SECRET` / `INGESTION_PREVIOUS_WEBHOOK_SECRET` in the
standalone ingestion CLI):

1. Generate a new secret (`openssl rand -hex 32`) in the approved secret manager.
2. Move the existing active secret into `GITHUB_WEBHOOK_SECRET_PREVIOUS` and set `GITHUB_WEBHOOK_SECRET` to the new secret in `/etc/leaderboard/secrets.env` (`0600 root:root`), then gracefully drain & restart `leaderboard.service` (`sudo systemctl restart leaderboard.service`).
3. Update the Webhook Secret in GitHub App settings to the new secret and verify incoming signed deliveries succeed (`HTTP 202`).
4. Once all in-flight retries signed with the old key have cleared, clear `GITHUB_WEBHOOK_SECRET_PREVIOUS=""` and restart `leaderboard.service`.

---

## App 2 — Browser Identity OAuth App ("Pick Your AI Leaderboard Sign-In")

Create a **separate GitHub OAuth App** (not a GitHub App and not the Discord
bridge OAuth App `Ov23liCQBvpEFQBbqsfZ`) under the **`Pick-Your-AI`**
organization (Settings → Developer settings → OAuth Apps → **New OAuth App**).

### 2.1 Exact registration manifest

| Setting | Production value | Staging value |
| --- | --- | --- |
| Application name | `Pick Your AI Leaderboard Sign-In` | `Pick Your AI Leaderboard Sign-In (Staging)` |
| Homepage URL | `https://leaderboard.pickyour.ai` | `https://staging.leaderboard.pickyour.ai` |
| Application description | `Sign in to Pick Your AI Leaderboard contributor controls (read-only public identity)` | `Staging sign-in for Pick Your AI Leaderboard contributor controls` |
| Authorization callback URL | `https://leaderboard.pickyour.ai/controls/auth/callback` | `https://staging.leaderboard.pickyour.ai/controls/auth/callback` |
| Enable Device Flow | **Unchecked** | **Unchecked** |

### 2.2 Compatibility verification with `apps/controls/src/github.mjs`

[apps/controls/src/github.mjs](../apps/controls/src/github.mjs) enforces four
strict security invariants that require an OAuth App registered exactly as above:

1. **Empty OAuth scope (`scope=""`):** `authorizationURL()` sends `scope=`
   (empty) and `allow_signup=false` with PKCE `S256` (`code_challenge` /
   `code_verifier`). During `exchange()`, `apps/controls/src/github.mjs`
   requires `token.scope === ""` and fails closed (`HTTP 502`) if GitHub returns
   any non-empty scope.
2. **Minimal stable identity read:** Fetches only `GET https://api.github.com/user`
   to capture the immutable numeric `user.id` (`actorId`). No email scope,
   repository scope, or organization membership write scope is requested or
   retained.
3. **Immediate token revocation (`HTTP 204`):** Inside a `finally` block (even
   if `/user` fails), `apps/controls/src/github.mjs` immediately revokes the
   transient OAuth access token via:
   ```http
   DELETE https://api.github.com/applications/{client_id}/token
   Authorization: Basic base64(client_id:client_secret)
   Content-Type: application/json

   {"access_token":"<transient-token>"}
   ```
   and requires exact HTTP **`204 No Content`** completion. The browser session
   cookie (`__Host-controls_session`, `HttpOnly; Secure; SameSite=Lax`, max
   900s) contains **no** GitHub OAuth token.
4. **Exact callback & origin match:** `createControlsServer` requires
   `origin` (`https://leaderboard.pickyour.ai`) to match the browser `Origin`
   header on all state-changing `POST` requests and redirects back with
   `HTTP 303 See Other` to `${origin}/account` after `/controls/auth/callback`
   completes.

---

## Secret Management & File Permissions Runbook

| Secret / file | Storage location on backend VM | Mode & owner | Rotation / custody rule |
| --- | --- | --- | --- |
| `GITHUB_APP_ID`, `GITHUB_WEBHOOK_SECRET`, `GITHUB_WEBHOOK_SECRET_PREVIOUS`, `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET`, `LEADERBOARD_CURSOR_SECRET`, `DATABASE_URL` | `/etc/leaderboard/secrets.env` (referenced by [infra/host/leaderboard.service](../infra/host/leaderboard.service); or `/etc/leaderboard/runtime.env` in `infra/hosting/systemd/leaderboard-runtime.service`) | `0600 root:root` (`secrets.env`) or `0640 root:leaderboard` (`runtime.env`) | Populated solely from approved secret manager; never committed, never prefixed `VITE_`, never printed to logs |
| Collection App RS256 private key PEM | `/etc/leaderboard/github-app.pem` (`GITHUB_APP_PRIVATE_KEY_PATH`) | `0640 root:leaderboard` (enforced by `bootstrap-vm.sh`) or `0600 leaderboard:leaderboard` | Verified RSA `>= 2048`-bit, non-symlink, `nlink == 1`, zero world access at startup by [infra/host/host-config.mjs](../infra/host/host-config.mjs); generate a second key in GitHub, swap file, restart, then delete old key in GitHub |
| Reviewed host source & policy config | `/etc/leaderboard/host-config.json` (`LEADERBOARD_CONFIG_PATH`) | `0640 root:leaderboard` | Non-secret approved inventory & receipts; must not be world-writable |
| Off-VM backup encryption key | `/etc/leaderboard/backup/backup-key.bin` | `0600 root:root` | Hidden from Node runtime via systemd `InaccessiblePaths=` |

Never pass private keys, `GITHUB_TOKEN`, or client secrets on command-line
arguments (they are visible in `/proc/<pid>/cmdline`). Pass credentials via
`0600` files or protected environment variables only.

---

## Step-by-Step Inventory Generation & Canary Verification

### Step 1: Build workspace packages

```sh
npm run build
```

### Step 2: Generate a reviewable public source inventory template

Run [scripts/build-source-inventory.mjs](../scripts/build-source-inventory.mjs)
read-only against `Pick-Your-AI` to capture immutable repository database IDs,
`visibility: "public"`, `default_branch`, and public Project v2 IDs (`PVT_...`)
into a reviewable non-secret candidate template for
`infra/host/config.production.json`:

```sh
# Using read-only Collection App credentials (recommended):
GITHUB_APP_ID="<new-collection-app-id>" \
GITHUB_APP_PRIVATE_KEY_PATH="/etc/leaderboard/github-app.pem" \
node scripts/build-source-inventory.mjs \
  --organization Pick-Your-AI \
  --installation-id "<installation-id>" \
  --allow-repos "Pick-Your-AI/pick-your-ai-leaderboard,Pick-Your-AI/pick-your-ai-website" \
  --output /tmp/config.production.candidate.json

# Validate an edited candidate offline before review:
node scripts/build-source-inventory.mjs --validate /tmp/config.production.candidate.json
```

The generator automatically:
- Rejects any private or non-public repository (`private_repository_rejected`)
  and any private Project v2 (`private_project_rejected`).
- Emits placeholder approval receipts (`PENDING_OWNER_APPROVAL_RECEIPT`) so
  `infra/host/server.mjs` **fails closed** until an organization owner reviews
  the inventory and substitutes attributable approval receipts.
- Never writes tokens, private keys, or credentials to the output file.

### Step 3: Run the executable canary verification (`#45` / `#50`)

Run [scripts/run-source-canary.mjs](../scripts/run-source-canary.mjs) (which
wraps [apps/pipeline/src/github-source-canary.mjs](../apps/pipeline/src/github-source-canary.mjs)
and `createGithubAppTokenProvider`) against one explicitly approved **public**
canary repository, issue, and pull request:

```sh
GITHUB_APP_ID="<new-collection-app-id>" \
GITHUB_APP_PRIVATE_KEY_PATH="/etc/leaderboard/github-app.pem" \
node scripts/run-source-canary.mjs \
  --installation-id "<installation-id>" \
  --repo-id "<immutable-repo-db-id>" \
  --repo-slug "Pick-Your-AI/<approved-canary-repo>" \
  --issue-number "<public-issue-number>" \
  --issue-id "<public-issue-db-id>" \
  --pr-number "<public-pr-number>" \
  --pr-id "<public-pr-db-id>" \
  --max-pages 10 \
  --output /tmp/canary-capability-receipt.json
```

The canary wrapper verifies and records a sanitized capability receipt:
1. **Zero mutation permissions:** Inspects GitHub's authoritative token grant
   metadata (`permissions` and `repository_selection`) from
   `POST /app/installations/{id}/access_tokens` and fails closed if **any**
   `write` or `admin` permission or **any** forbidden scope (`administration`,
   `members`, `secrets`, `security_events`) is present.
2. **REST read & checkpoint parity:** Executes
   `runGithubSourceCanary` across both `scan` and `reuse` phases, verifying
   public repo visibility, `issue_events` and `pull_reviews` pagination, and
   identical retained identity/observation digests on checkpoint reopen.
3. **GraphQL read access:** Executes a single read-only GraphQL query verifying
   `repository.databaseId`, `isPrivate === false`, default branch, issue/PR
   counts, and organization `projectsV2` read access.
4. **Secret redaction:** Scrubs and asserts zero raw keys, JWTs, or tokens exist
   in the receipt or error output.

---

## Registration & Verification Sign-Off Checklist (`#41`, `#44`, `#50`, `#53`)

| Gate | Requirement | Status | Evidence link |
| --- | --- | --- | --- |
| `#41` / `#44` | Collection GitHub App registered on `Pick-Your-AI` (separate from Discord bridge App `6066864`) with read-only permissions and "Only select repositories" | Pending | _Attach App ID, permission screenshot/receipt & installation ID_ |
| `#44` | Browser Identity OAuth App registered on `Pick-Your-AI` (separate from `Ov23liCQBvpEFQBbqsfZ`) with exact `/controls/auth/callback` and empty `scope=""` + `204` revocation verified | Pending | _Attach staging OAuth login + revocation test receipt_ |
| `#50` / `#45` | `scripts/run-source-canary.mjs` executed against approved canary repo; sanitized capability receipt confirms REST, GraphQL, issue events, PR reviews, and zero write/admin permissions | Pending | _Attach sanitized JSON capability receipt_ |
| `#53` | `scripts/build-source-inventory.mjs` output reviewed and signed off with immutable repo IDs, public Project v2 IDs, and attributable owner approval receipts | Pending | _Attach reviewed inventory diff & owner approval comment_ |
