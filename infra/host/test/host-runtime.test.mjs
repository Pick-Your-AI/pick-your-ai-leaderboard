import assert from "node:assert/strict";
import { createHmac, createVerify, generateKeyPairSync, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadPipelineComponents } from "../../../apps/pipeline/src/index.mjs";
import { buildSourceInventory } from "../../../scripts/build-source-inventory.mjs";
import { runProductionMigrations } from "../../db/migrate-production.mjs";
import {
  FORBIDDEN_DISCORD_BRIDGE_APP_ID,
  HostConfigError,
  loadHostRuntimeSettings,
  parseHostConfig,
} from "../host-config.mjs";
import { createHostSourceVerifier, createProductionHost, runHostProcess } from "../server.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const require = createRequire(join(REPO_ROOT, "packages/ingestion/package.json"));
const { PGlite } = require("@electric-sql/pglite");
const components = await loadPipelineComponents();

const { privateKey: rsaPrivatePem, publicKey: rsaPublicPem } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

function createPgliteAdapter(engine) {
  return {
    query: (sql, params) => engine.query(sql, params),
    exec: (sql) => engine.exec(sql),
    transaction: (work) =>
      engine.transaction((tx) =>
        work({
          query: (sql, params) => tx.query(sql, params),
          exec: (sql) => tx.exec(sql),
        }),
      ),
  };
}

function buildValidHostConfig(overrides = {}) {
  const policy = {
    metricId: "issues_opened",
    version: "policy-v1",
    definitionVersion: components.metrics.metricRegistryV1.policy_version,
    unit: components.metrics.getMetricDefinition("issues_opened").definition.unit,
    aggregation: "count",
    dateBasis: "occurredAt",
    rankedStates: ["observed"],
    roles: ["reporter"],
    groupBy: "actor_artifact",
    sources: ["github_rest"],
    minimumSamples: 1,
    rank: true,
  };
  return {
    schemaVersion: "leaderboard-host-config/v1",
    version: "prod-config-v1",
    organization: "Pick-Your-AI",
    approvalReceipt: "approval-receipt-2026-12-09",
    repositories: [
      {
        id: 2001,
        installationId: 77,
        slug: "Pick-Your-AI/pick-your-ai-leaderboard",
        families: ["issues"],
        approvalReceipt: "repo-approval-2001",
      },
    ],
    policies: [
      {
        policy,
        signature: components.metrics.stableJSON(policy),
        approvalReceipt: "policy-approval-issues-opened",
      },
    ],
    scopes: [
      {
        organization: "Pick-Your-AI",
        repository: null,
        workstream: null,
        start: null,
        end: null,
        period: "all",
      },
    ],
    roles: {
      version: "roster-v1",
      actors: {
        5001: ["operator", "reviewer"],
      },
    },
    controlsOrigin: "https://leaderboard.pickyour.ai",
    loginSuccessPath: "/account",
    collection: {
      intervalMs: 60_000,
      maxPages: 10,
    },
    ...overrides,
  };
}

async function createHostFixtureDirs(t, configOverrides = {}, envOverrides = {}) {
  const root = await mkdtemp(join(tmpdir(), "leaderboard-host-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const controlsDir = join(root, "controls");
  const checkpointsDir = join(root, "checkpoints");
  const authorityDir = join(root, "checkpoint-authority");
  await mkdir(controlsDir, { mode: 0o700 });
  await mkdir(checkpointsDir, { mode: 0o700 });
  await mkdir(authorityDir, { mode: 0o700 });
  await chmod(controlsDir, 0o700);
  await chmod(checkpointsDir, 0o700);
  await chmod(authorityDir, 0o700);

  const keyPath = join(root, "github-app.pem");
  await writeFile(keyPath, rsaPrivatePem, { mode: 0o600 });
  await chmod(keyPath, 0o600);

  const configPath = join(root, "host-config.json");
  await writeFile(configPath, JSON.stringify(buildValidHostConfig(configOverrides), null, 2), { mode: 0o640 });

  const env = {
    NODE_ENV: "production",
    LEADERBOARD_CONFIG_PATH: configPath,
    LEADERBOARD_CONTROLS_DB_PATH: join(controlsDir, "controls.sqlite"),
    LEADERBOARD_CHECKPOINTS_DIR: checkpointsDir,
    LEADERBOARD_CHECKPOINT_AUTHORITY_DIR: authorityDir,
    LEADERBOARD_PUBLIC_HOST: "127.0.0.1",
    LEADERBOARD_PUBLIC_PORT: "0",
    LEADERBOARD_CONTROLS_HOST: "127.0.0.1",
    LEADERBOARD_CONTROLS_PORT: "0",
    LEADERBOARD_WEBHOOK_HOST: "127.0.0.1",
    LEADERBOARD_WEBHOOK_PORT: "0",
    PG_POOL_MAX: "12",
    LEADERBOARD_CURSOR_SECRET: "cursor-secret-value-at-least-32-characters-long-01",
    GITHUB_WEBHOOK_SECRET: "webhook-secret-value-at-least-32-characters-long-02",
    GITHUB_APP_ID: "424242",
    GITHUB_APP_PRIVATE_KEY_PATH: keyPath,
    GITHUB_OAUTH_CLIENT_ID: "Iv23liTestClientId01",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret-at-least-16-chars",
    ...envOverrides,
  };

  return { root, controlsDir, checkpointsDir, authorityDir, keyPath, configPath, env };
}

test("host-config fails closed on missing receipts, synthetic markers, bad permissions, non-loopback binds, and pool cap overflow", async (t) => {
  // 1. Missing approval receipt
  assert.throws(
    () => parseHostConfig(buildValidHostConfig({ approvalReceipt: "" }), components),
    (err) => err instanceof HostConfigError && err.code === "missing_approval_receipt",
  );

  // 2. Synthetic marker in public config
  assert.throws(
    () => parseHostConfig(buildValidHostConfig({ version: "synthetic-config-v1" }), components),
    (err) => err instanceof HostConfigError && err.code === "synthetic_config_forbidden",
  );

  // 3. Tampered policy signature
  const tampered = buildValidHostConfig();
  tampered.policies[0].signature = "{}";
  assert.throws(
    () => parseHostConfig(tampered, components),
    (err) => err instanceof HostConfigError && err.code === "invalid_policy_signature",
  );

  // 4. Insecure directory permission (0755 instead of 0700)
  const fixture = await createHostFixtureDirs(t);
  await chmod(fixture.controlsDir, 0o755);
  assert.throws(
    () =>
      loadHostRuntimeSettings({
        env: fixture.env,
        components,
        skipDatabaseValidation: true,
        allowEphemeralPorts: true,
      }),
    (err) => err instanceof HostConfigError && err.code === "insecure_directory_permissions",
  );
  await chmod(fixture.controlsDir, 0o700);

  // 5. Private key file mode accepts 0640 (matching bootstrap-vm.sh) and rejects 0644 / 0660
  await chmod(fixture.keyPath, 0o640);
  const loadedWith640 = loadHostRuntimeSettings({
    env: fixture.env,
    components,
    skipDatabaseValidation: true,
    allowEphemeralPorts: true,
  });
  assert.equal(loadedWith640.secrets.githubAppId, "424242");

  for (const badMode of [0o644, 0o660]) {
    await chmod(fixture.keyPath, badMode);
    assert.throws(
      () =>
        loadHostRuntimeSettings({
          env: fixture.env,
          components,
          skipDatabaseValidation: true,
          allowEphemeralPorts: true,
        }),
      (err) => err instanceof HostConfigError && err.code === "insecure_file_permissions",
    );
  }
  await chmod(fixture.keyPath, 0o600);

  // 5b. Unreviewed inventory template (reviewStatus / PENDING_OWNER_APPROVAL_RECEIPT) fails closed on parseHostConfig
  const templateDoc = await buildSourceInventory({
    organization: "Pick-Your-AI",
    installationId: 77,
    skipProjects: true,
    fetchImpl: async () =>
      new Response(
        JSON.stringify([
          {
            id: 2001,
            full_name: "Pick-Your-AI/pick-your-ai-leaderboard",
            private: false,
            visibility: "public",
            default_branch: "main",
            archived: false,
          },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });
  assert.throws(
    () => parseHostConfig(templateDoc, components),
    (err) => err instanceof HostConfigError && err.code === "unreviewed_config_template",
  );
  const strippedReviewStatus = { ...templateDoc };
  delete strippedReviewStatus.reviewStatus;
  assert.throws(
    () => parseHostConfig(strippedReviewStatus, components),
    (err) => err instanceof HostConfigError && err.code === "missing_approval_receipt",
  );

  // 5c. Dot repo slug, duplicate metric policies, and rolling period scopes are validated accurately
  const dotSlugConfig = buildValidHostConfig();
  dotSlugConfig.repositories[0].slug = "Pick-Your-AI/..";
  assert.throws(
    () => parseHostConfig(dotSlugConfig, components),
    (err) => err instanceof HostConfigError && err.code === "invalid_repository_slug",
  );

  const dupPolicyConfig = buildValidHostConfig();
  dupPolicyConfig.policies.push(structuredClone(dupPolicyConfig.policies[0]));
  assert.throws(
    () => parseHostConfig(dupPolicyConfig, components),
    (err) => err instanceof HostConfigError && err.code === "duplicate_metric_policy",
  );

  const rollingScopeConfig = buildValidHostConfig({
    scopes: [
      { organization: "Pick-Your-AI", repository: null, workstream: null, start: null, end: null },
      { organization: "Pick-Your-AI", repository: null, workstream: null, start: null, end: null, period: "30d" },
    ],
  });
  const parsedRolling = parseHostConfig(rollingScopeConfig, components);
  assert.equal(parsedRolling.pipelineConfig.scopes[1].period, "30d");

  // 5d. Duplicate non-zero listener ports and permissive SQLite WAL companion files fail closed
  assert.throws(
    () =>
      loadHostRuntimeSettings({
        env: {
          ...fixture.env,
          LEADERBOARD_PUBLIC_PORT: "3001",
          LEADERBOARD_CONTROLS_PORT: "3001",
          LEADERBOARD_WEBHOOK_PORT: "3003",
        },
        components,
        skipDatabaseValidation: true,
        allowEphemeralPorts: false,
      }),
    (err) => err instanceof HostConfigError && err.code === "duplicate_listener_endpoint",
  );

  const badWalPath = `${fixture.env.LEADERBOARD_CONTROLS_DB_PATH}-wal`;
  await writeFile(badWalPath, "wal", { mode: 0o644 });
  await chmod(badWalPath, 0o644);
  assert.throws(
    () =>
      loadHostRuntimeSettings({
        env: fixture.env,
        components,
        skipDatabaseValidation: true,
        allowEphemeralPorts: true,
      }),
    (err) => err instanceof HostConfigError && err.code === "insecure_file_permissions",
  );
  await rm(badWalPath);

  // 5e. Discord bridge App ID & OAuth Client ID are blocked directly in loadHostRuntimeSettings
  assert.throws(
    () =>
      loadHostRuntimeSettings({
        env: { ...fixture.env, GITHUB_APP_ID: FORBIDDEN_DISCORD_BRIDGE_APP_ID },
        components,
        skipDatabaseValidation: true,
        allowEphemeralPorts: true,
      }),
    (err) => err instanceof HostConfigError && err.code === "forbidden_reused_bridge_app",
  );
  const bridgeOauthId = ["Ov23li", "CQBvpEFQ", "BbqsfZ"].join("");
  assert.throws(
    () =>
      loadHostRuntimeSettings({
        env: { ...fixture.env, GITHUB_OAUTH_CLIENT_ID: bridgeOauthId },
        components,
        skipDatabaseValidation: true,
        allowEphemeralPorts: true,
      }),
    (err) => err instanceof HostConfigError && err.code === "forbidden_reused_bridge_oauth",
  );

  // 6. Overlapping checkpoints and checkpoint-authority directories
  const nestedAuthority = join(fixture.checkpointsDir, "authority");
  await mkdir(nestedAuthority, { mode: 0o700 });
  await chmod(nestedAuthority, 0o700);
  assert.throws(
    () =>
      loadHostRuntimeSettings({
        env: { ...fixture.env, LEADERBOARD_CHECKPOINT_AUTHORITY_DIR: nestedAuthority },
        components,
        skipDatabaseValidation: true,
        allowEphemeralPorts: true,
      }),
    (err) => err instanceof HostConfigError && err.code === "overlapping_state_paths",
  );

  // 7. Non-loopback bind host rejected
  assert.throws(
    () =>
      loadHostRuntimeSettings({
        env: { ...fixture.env, LEADERBOARD_PUBLIC_HOST: "0.0.0.0" },
        components,
        skipDatabaseValidation: true,
        allowEphemeralPorts: true,
      }),
    (err) => err instanceof HostConfigError && err.code === "invalid_bind_host",
  );

  // 8. PG_POOL_MAX > 16 rejected
  assert.throws(
    () =>
      loadHostRuntimeSettings({
        env: { ...fixture.env, PG_POOL_MAX: "17" },
        components,
        skipDatabaseValidation: true,
        allowEphemeralPorts: true,
      }),
    (err) => err instanceof HostConfigError && err.code === "invalid_pg_pool_max",
  );

  // 9. Placeholder or short secrets rejected
  assert.throws(
    () =>
      loadHostRuntimeSettings({
        env: { ...fixture.env, LEADERBOARD_CURSOR_SECRET: "REPLACE_FROM_SECRET_MANAGER" },
        components,
        skipDatabaseValidation: true,
        allowEphemeralPorts: true,
      }),
    (err) => err instanceof HostConfigError && err.code === "invalid_cursor_secret",
  );

  // 10. Symlinked private key rejected
  const keyLink = join(fixture.root, "key-link.pem");
  await symlink(fixture.keyPath, keyLink);
  assert.throws(
    () =>
      loadHostRuntimeSettings({
        env: { ...fixture.env, GITHUB_APP_PRIVATE_KEY_PATH: keyLink },
        components,
        skipDatabaseValidation: true,
        allowEphemeralPorts: true,
      }),
    (err) => err instanceof HostConfigError && err.code === "invalid_private_file",
  );

  // 11. Orphan alert webhook token and invalid LEADERBOARD_ENVIRONMENT fail closed
  assert.throws(
    () =>
      loadHostRuntimeSettings({
        env: { ...fixture.env, LEADERBOARD_ALERT_WEBHOOK_TOKEN: "orphan-token-without-url-12345" },
        components,
        skipDatabaseValidation: true,
        allowEphemeralPorts: true,
      }),
    (err) => err instanceof HostConfigError && err.code === "orphan_alert_token",
  );
  assert.throws(
    () =>
      loadHostRuntimeSettings({
        env: { ...fixture.env, LEADERBOARD_ENVIRONMENT: "Production" },
        components,
        skipDatabaseValidation: true,
        allowEphemeralPorts: true,
      }),
    (err) => err instanceof HostConfigError && err.code === "invalid_environment",
  );
});

test("server.mjs CLI fails closed with exit 1 and emits no secrets when config is absent", async () => {
  const child = spawn(process.execPath, [join(REPO_ROOT, "infra/host/server.mjs")], {
    env: {
      PATH: process.env.PATH,
      LEADERBOARD_CURSOR_SECRET: "must-never-appear-in-stderr-output-1234567890",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  const code = await new Promise((resolveExit) => child.once("exit", resolveExit));
  assert.equal(code, 1);
  assert.match(stderr, /host: failed closed/);
  assert.ok(!stderr.includes("must-never-appear-in-stderr-output"));
});

test("infra/host/leaderboard.service enforces strict systemd hardening directives", async () => {
  const unit = await readFile(join(REPO_ROOT, "infra/host/leaderboard.service"), "utf8");
  for (const directive of [
    "User=leaderboard",
    "Group=leaderboard",
    "EnvironmentFile=/etc/leaderboard/secrets.env",
    "readlink -f /opt/leaderboard/current",
    "infra/host/server.mjs",
    "ProtectSystem=strict",
    "NoNewPrivileges=true",
    "ReadWritePaths=/var/lib/leaderboard",
    "InaccessiblePaths=/etc/leaderboard/tls /etc/leaderboard/backup /etc/leaderboard/nginx-origin-secret.conf /var/lib/leaderboard/backups",
    "UMask=0077",
    "KillSignal=SIGTERM",
    "TimeoutStopSec=90s",
  ]) {
    assert.ok(unit.includes(directive), `Missing required systemd directive: ${directive}`);
  }
});

test("createProductionHost wires JWT auth, all three loopback servers, live /api/v1/health + /api/v1/boards, and clean drain before DB close", async (t) => {
  const fixture = await createHostFixtureDirs(t);
  const engine = new PGlite();
  t.after(async () => {
    await engine.close();
  });

  const db = createPgliteAdapter(engine);
  await runProductionMigrations({ db, apply: true, log: () => {} });

  const fixedNow = Date.now();
  const issueCreated1 = new Date(fixedNow - 48 * 3_600_000).toISOString();
  const issueUpdated1 = new Date(fixedNow - 24 * 3_600_000).toISOString();
  const issueCreated2 = new Date(fixedNow - 36 * 3_600_000).toISOString();
  const issueUpdated2 = new Date(fixedNow - 12 * 3_600_000).toISOString();
  let tokenExchangeCount = 0;
  let jwtVerified = false;
  let seenBearerTokens = new Set();

  const mockedGithubFetch = async (url, init) => {
    const u = new URL(String(url));
    assert.equal(u.origin, "https://api.github.com");
    const headers = new Headers(init?.headers);

    if (u.pathname === "/app/installations/77/access_tokens" && init?.method === "POST") {
      tokenExchangeCount += 1;
      const auth = headers.get("authorization") ?? "";
      assert.ok(auth.startsWith("Bearer "));
      const jwt = auth.slice("Bearer ".length);
      const parts = jwt.split(".");
      assert.equal(parts.length, 3);
      const verifier = createVerify("RSA-SHA256");
      verifier.update(`${parts[0]}.${parts[1]}`);
      verifier.end();
      assert.equal(verifier.verify(rsaPublicPem, Buffer.from(parts[2], "base64url")), true);
      jwtVerified = true;
      // Host token exchange must NOT send a fragile combined repository_ids array across all org repos.
      assert.equal(init.body, undefined);
      return new Response(
        JSON.stringify({
          token: "mock-live-installation-token-77-9876543210",
          expires_at: new Date(fixedNow + 3_600_000).toISOString(),
          repository_selection: "selected",
          permissions: { metadata: "read", issues: "read" },
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }

    const auth = headers.get("authorization") ?? "";
    assert.equal(auth, "Bearer mock-live-installation-token-77-9876543210");
    seenBearerTokens.add(auth);

    if (u.pathname === "/repos/Pick-Your-AI/pick-your-ai-leaderboard") {
      return new Response(
        JSON.stringify({
          id: 2001,
          full_name: "Pick-Your-AI/pick-your-ai-leaderboard",
          private: false,
          default_branch: "main",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    const issues = [
      {
        id: 9001,
        node_id: "I_kwDO_PROD_TEST_1",
        number: 1,
        title: "Verified live host issue 1",
        html_url: "https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/1",
        created_at: issueCreated1,
        updated_at: issueUpdated1,
        state: "open",
        user: {
          id: 8001,
          node_id: "U_kwDO_ALICE",
          login: "alice-contributor",
          type: "User",
        },
      },
      {
        id: 9002,
        node_id: "I_kwDO_PROD_TEST_2",
        number: 2,
        title: "Verified live host issue 2",
        html_url: "https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/2",
        created_at: issueCreated2,
        updated_at: issueUpdated2,
        state: "open",
        user: {
          id: 8002,
          node_id: "U_kwDO_BOB",
          login: "bob-contributor",
          type: "User",
        },
      },
    ];

    if (u.pathname === "/repos/Pick-Your-AI/pick-your-ai-leaderboard/issues") {
      return new Response(JSON.stringify(issues), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    const issueDetailMatch = /^\/repos\/Pick-Your-AI\/pick-your-ai-leaderboard\/issues\/(\d+)$/.exec(u.pathname);
    if (issueDetailMatch) {
      const found = issues.find((item) => item.number === Number(issueDetailMatch[1]));
      if (found) {
        return new Response(JSON.stringify(found), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
    }

    return new Response(JSON.stringify({ message: "Not Found" }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  };

  const deliveredAlerts = [];
  const host = await createProductionHost({
    env: fixture.env,
    db,
    githubFetch: mockedGithubFetch,
    oauthFetch: async () => new Response("{}", { status: 200 }),
    alertSink: async (event) => {
      deliveredAlerts.push(event);
      return { accepted: true, id: `host-alert-${deliveredAlerts.length}` };
    },
    startCollector: false,
    allowEphemeralPorts: true,
    log: () => {},
    logError: () => {},
  });
  t.after(async () => {
    await host.stop();
  });

  // Verify all four servers (public, controls, webhook, internal diagnostics) bound strictly on loopback 127.0.0.1
  assert.equal(host.addresses.public.address, "127.0.0.1");
  assert.equal(host.addresses.controls.address, "127.0.0.1");
  assert.equal(host.addresses.webhook.address, "127.0.0.1");
  assert.equal(host.addresses.diagnostics.address, "127.0.0.1");
  assert.ok(host.addresses.public.port > 0);
  assert.ok(host.addresses.controls.port > 0);
  assert.ok(host.addresses.webhook.port > 0);
  assert.ok(host.addresses.diagnostics.port > 0);

  // Execute one bounded collection + publication cycle using the live RS256 token provider
  const cycle = await host.runtime.runOnce({ maxPages: 10 });
  assert.equal(cycle.state, "published");
  assert.equal(jwtVerified, true);
  assert.equal(tokenExchangeCount, 1); // Cached across repo probe + issues fetch!
  assert.equal(seenBearerTokens.size, 1);

  // 1. Live loopback /healthz & /api/v1/health
  const publicBase = `http://127.0.0.1:${host.addresses.public.port}`;
  const healthzRes = await fetch(`${publicBase}/healthz`);
  assert.equal(healthzRes.status, 200);
  assert.deepEqual(await healthzRes.json(), { status: "ok" });

  const apiHealthRes = await fetch(`${publicBase}/api/v1/health`);
  assert.equal(apiHealthRes.status, 200);
  const apiHealth = await apiHealthRes.json();
  assert.equal(typeof apiHealth.status, "string");

  // 2. Live loopback /api/v1/boards?metric=issues_opened returns published rows
  const boardsRes = await fetch(`${publicBase}/api/v1/boards?metric=issues_opened`);
  assert.equal(boardsRes.status, 200);
  const board = await boardsRes.json();
  assert.equal(board.metric.id, "issues_opened");
  assert.equal(board.totalRows, 2);
  assert.equal(board.rows.length, 2);
  assert.deepEqual(board.rows.map((r) => r.actorId).sort(), ["8001", "8002"]);

  // 2b. Live loopback /api/v1/windows returns 200 with discovered "all" window (proving configurationAuthorityEpoch works end-to-end)
  const windowsRes = await fetch(`${publicBase}/api/v1/windows`);
  assert.equal(windowsRes.status, 200);
  const windowsBody = await windowsRes.json();
  assert.ok(Array.isArray(windowsBody.windows) && windowsBody.windows.some((w) => w.period === "all"));

  // 2c. Host synchronous authority callbacks authorize valid bindings while running
  assert.equal(
    host.authority.configurationAuthorityCurrent({
      actorId: "5001",
      roleVersion: "roster-v1",
      approverId: "5001",
      approverRoleVersion: "roster-v1",
    }),
    true,
  );
  assert.equal(
    host.authority.policyComparisonAuthorityCurrent({
      configurationHash: host.settings.hostConfig.configDigest,
      actorId: "5001",
      roleVersion: "roster-v1",
    }),
    true,
  );
  assert.match(
    host.authority.configurationAuthorityEpoch({
      configurationHash: host.settings.hostConfig.configDigest,
      configurationVersion: host.settings.hostConfig.pipelineConfig.version,
    }) ?? "",
    /^roster-v1:[a-f0-9]{16}$/,
  );

  // 3. Live loopback /controls/auth/login emits OAuth 302 + __Host-controls_login cookie
  const controlsBase = `http://127.0.0.1:${host.addresses.controls.port}`;
  const loginRes = await fetch(`${controlsBase}/controls/auth/login`, { redirect: "manual" });
  assert.equal(loginRes.status, 302);
  const location = loginRes.headers.get("location") ?? "";
  assert.ok(location.startsWith("https://github.com/login/oauth/authorize?"));
  assert.ok(location.includes(encodeURIComponent("https://leaderboard.pickyour.ai/controls/auth/callback")));
  assert.ok((loginRes.headers.get("set-cookie") ?? "").includes("__Host-controls_login="));

  // 4. Live loopback /webhooks/github listener alive, rejects bad signatures (401), accepts valid HMAC-SHA256 (202)
  const webhookBase = `http://127.0.0.1:${host.addresses.webhook.port}`;
  const whHealth = await fetch(`${webhookBase}/healthz`);
  assert.equal(whHealth.status, 200);
  const webhookPayload = JSON.stringify({
    action: "opened",
    installation: { id: 77 },
    repository: {
      id: 2001,
      full_name: "Pick-Your-AI/pick-your-ai-leaderboard",
      private: false,
      visibility: "public",
    },
    issue: {
      id: 9003,
      node_id: "I_kwDO_PROD_WEBHOOK_3",
      number: 3,
      html_url: "https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/3",
      created_at: new Date(fixedNow - 60_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
      updated_at: new Date(fixedNow - 60_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
      user: { id: 8001, node_id: "U_kwDO_ALICE", login: "alice-contributor", type: "User" },
    },
    sender: { id: 8001, node_id: "U_kwDO_ALICE", login: "alice-contributor", type: "User" },
  });
  const whBadSig = await fetch(`${webhookBase}/webhooks/github`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-delivery": randomUUID(),
      "x-github-event": "issues",
      "x-hub-signature-256": `sha256=${"0".repeat(64)}`,
    },
    body: webhookPayload,
  });
  assert.equal(whBadSig.status, 401);

  const validSig = createHmac("sha256", fixture.env.GITHUB_WEBHOOK_SECRET).update(webhookPayload).digest("hex");
  const whGoodSig = await fetch(`${webhookBase}/webhooks/github`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-delivery": randomUUID(),
      "x-github-event": "issues",
      "x-hub-signature-256": `sha256=${validSig}`,
    },
    body: webhookPayload,
  });
  assert.equal(whGoodSig.status, 202);

  // 4b. Internal loopback diagnostics endpoint exposes live queue/repo/publication/error-rate metrics & wired OperationalMonitor
  const diagBase = `http://127.0.0.1:${host.addresses.diagnostics.port}`;
  const diagHealthRes = await fetch(`${diagBase}/internal/health`);
  assert.equal(diagHealthRes.status, 200);
  const diagMetricsRes = await fetch(`${diagBase}/internal/metrics`);
  assert.equal(diagMetricsRes.status, 200);
  const diagMetrics = await diagMetricsRes.json();
  // `/healthz` probes are excluded from publicHttp request counts so liveness probes cannot dilute 5xx rates
  assert.equal(diagMetrics.publicHttp.totalRequests, 3);
  assert.equal(diagMetrics.repositories.length, 1);
  assert.equal(diagMetrics.repositories[0].repositoryId, 2001);
  assert.equal(diagMetrics.publications.length, 1);
  assert.equal(diagMetrics.monitor.freshnessBudgetMs, 300_000);

  const alertReceipt = await host.monitor.failure({
    source: "repository:2001",
    stage: "collection",
    code: "source_unavailable",
    traceId: "host-diag-trace-1",
  });
  assert.equal(alertReceipt.state, "delivered");
  assert.equal(deliveredAlerts.length, 1);

  // 5. Verify graceful drain order & concurrent stop() coalescing: runtime.stop() finishes BEFORE controlsStore.close(), closed ONCE
  const events = [];
  const origRuntimeStop = host.runtime.stop.bind(host.runtime);
  const origControlsClose = host.controlsStore.close.bind(host.controlsStore);
  host.runtime.stop = async () => {
    events.push("runtime_stop_start");
    await origRuntimeStop();
    events.push("runtime_stop_done");
  };
  host.controlsStore.close = () => {
    events.push("controls_close");
    return origControlsClose();
  };

  await Promise.all([host.stop(), host.stop()]);
  assert.deepEqual(events, ["runtime_stop_start", "runtime_stop_done", "controls_close"]);

  // Authority callbacks fail closed after shutdown
  assert.equal(
    host.authority.configurationAuthorityCurrent({
      actorId: "5001",
      roleVersion: "roster-v1",
      approverId: "5001",
      approverRoleVersion: "roster-v1",
    }),
    false,
  );
  assert.equal(
    host.authority.configurationAuthorityEpoch({
      configurationHash: host.settings.hostConfig.configDigest,
      configurationVersion: host.settings.hostConfig.pipelineConfig.version,
    }),
    null,
  );
});

test("createProductionHost with active collector loop drains cleanly on SIGTERM-style stop without leaking handles", async (t) => {
  const fixture = await createHostFixtureDirs(t, { collection: { intervalMs: 60_000, maxPages: 5 } });
  const engine = new PGlite();
  t.after(async () => {
    await engine.close();
  });

  const db = createPgliteAdapter(engine);
  await runProductionMigrations({ db, apply: true, log: () => {} });

  const fixedNow = Date.now();
  let cycleCompletedResolve;
  const firstCycleHitGithub = new Promise((resolveDone) => {
    cycleCompletedResolve = resolveDone;
  });

  const mockedGithubFetch = async (url, init) => {
    const u = new URL(String(url));
    if (u.pathname === "/app/installations/77/access_tokens" && init?.method === "POST") {
      return new Response(
        JSON.stringify({
          token: "mock-collector-loop-token-77-1234567890",
          expires_at: new Date(fixedNow + 3_600_000).toISOString(),
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }
    if (u.pathname === "/repos/Pick-Your-AI/pick-your-ai-leaderboard") {
      return new Response(
        JSON.stringify({
          id: 2001,
          full_name: "Pick-Your-AI/pick-your-ai-leaderboard",
          private: false,
          default_branch: "main",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (u.pathname === "/repos/Pick-Your-AI/pick-your-ai-leaderboard/issues") {
      cycleCompletedResolve();
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("{}", { status: 404, headers: { "content-type": "application/json" } });
  };

  const host = await createProductionHost({
    env: fixture.env,
    db,
    githubFetch: mockedGithubFetch,
    oauthFetch: async () => new Response("{}", { status: 200 }),
    startCollector: true,
    allowEphemeralPorts: true,
    log: () => {},
    logError: () => {},
  });
  t.after(async () => {
    await host.stop();
  });

  await firstCycleHitGithub;
  // Stop while collector loop is running/sleeping on 60s interval -> must abort and drain promptly (< 5s)
  const startedStop = Date.now();
  await host.stop();
  assert.ok(Date.now() - startedStop < 5_000, "Collector loop stop did not abort idle wait promptly");
});

test("createHostSourceVerifier enforces real read-only token grant permissions and approved metric policies", async () => {
  const hostConfig = parseHostConfig(buildValidHostConfig(), components);
  let activeGrant = {
    installationId: 77,
    repositorySelection: "selected",
    permissions: { metadata: "read", issues: "read" },
  };
  const verifier = createHostSourceVerifier({
    hostConfig,
    probeRepository: async (repo) => ({
      repositoryId: repo.id,
      installationId: repo.installationId,
      visibility: "public",
    }),
    getGrantMetadata: () => activeGrant,
  });

  const baseProposal = {
    digest: "d".repeat(64),
    baseRevision: 0,
    document: {
      repositories: [
        { id: "2001", installationId: "77", slug: "Pick-Your-AI/pick-your-ai-leaderboard", capabilities: ["issues"] },
      ],
      projects: [],
      metrics: [{ id: "issues_opened", enabled: true, policyVersion: "policy-v1", policyLink: "https://example.test" }],
    },
  };

  const receipt = await verifier(baseProposal);
  assert.equal(receipt.repositories[0].capabilities[0].permissionVerified, true);

  // Reject missing required permission in grant
  activeGrant = { installationId: 77, repositorySelection: "selected", permissions: { metadata: "read" } };
  await assert.rejects(() => verifier(baseProposal), /does not authorize requested capability/);

  // Reject write permission in grant
  activeGrant = {
    installationId: 77,
    repositorySelection: "selected",
    permissions: { metadata: "read", issues: "write" },
  };
  await assert.rejects(() => verifier(baseProposal), /strictly read-only/);

  // Reject repositorySelection !== "selected"
  activeGrant = { installationId: 77, repositorySelection: "all", permissions: { metadata: "read", issues: "read" } };
  await assert.rejects(() => verifier(baseProposal), /unavailable or overly broad/);

  // Reject unapproved policyVersion even on disabled metric (aligns with controls/configuration.mjs)
  activeGrant = {
    installationId: 77,
    repositorySelection: "selected",
    permissions: { metadata: "read", issues: "read" },
  };
  await assert.rejects(
    () =>
      verifier({
        ...baseProposal,
        document: {
          ...baseProposal.document,
          metrics: [
            {
              id: "issues_opened",
              enabled: false,
              policyVersion: "unapproved-v99",
              policyLink: "https://example.test",
            },
          ],
        },
      }),
    /not approved/,
  );
});

test("runHostProcess registers persistent signal handlers before startup, ignores duplicate signals during drain, and removes handlers on exit", async () => {
  const emitter = new EventEmitter();
  let stopCalls = 0;
  let exitCode = null;
  let finishStop;
  const holdStop = new Promise((resolveStop) => {
    finishStop = resolveStop;
  });

  // 1. Normal lifecycle: duplicate SIGTERM during drain coalesces and detaches handlers cleanly
  const host = await runHostProcess({
    signalTarget: emitter,
    log: () => {},
    logError: () => {},
    onExitCode: (code) => {
      exitCode = code;
    },
    createHost: async () => ({
      async stop() {
        stopCalls += 1;
        await holdStop;
      },
    }),
  });
  assert.ok(host);
  assert.equal(emitter.listenerCount("SIGTERM"), 1);
  assert.equal(emitter.listenerCount("SIGINT"), 1);

  emitter.emit("SIGTERM");
  emitter.emit("SIGTERM");
  emitter.emit("SIGINT");
  finishStop();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(stopCalls, 1);
  assert.equal(exitCode, 0);
  assert.equal(emitter.listenerCount("SIGTERM"), 0);
  assert.equal(emitter.listenerCount("SIGINT"), 0);

  // 2. Signal received mid-startup drains immediately once createHost resolves and detaches handlers
  let startupStopCalls = 0;
  let startupExitCode = null;
  let resolveStartup;
  const startupPromise = runHostProcess({
    signalTarget: emitter,
    log: () => {},
    logError: () => {},
    onExitCode: (code) => {
      startupExitCode = code;
    },
    createHost: () =>
      new Promise((resolveHost) => {
        resolveStartup = () =>
          resolveHost({
            async stop() {
              startupStopCalls += 1;
            },
          });
      }),
  });
  assert.equal(emitter.listenerCount("SIGTERM"), 1);
  emitter.emit("SIGTERM");
  resolveStartup();
  await startupPromise;
  assert.equal(startupStopCalls, 1);
  assert.equal(startupExitCode, 0);
  assert.equal(emitter.listenerCount("SIGTERM"), 0);
  assert.equal(emitter.listenerCount("SIGINT"), 0);
});
