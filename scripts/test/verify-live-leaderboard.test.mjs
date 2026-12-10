import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { createService } from "../../apps/service/dist/app.js";
import { legacyScope, scopeFixture } from "../../tests/fixtures/public-scope.mjs";
import {
  READBACK_RECEIPT_SCHEMA,
  ReadbackError,
  buildUrlLengthProbePath,
  verifyEmbeddedMetaCspAndRobots,
  verifyLiveLeaderboard,
} from "../deploy/verify-live-leaderboard.mjs";

const COMMIT_SHA = "a".repeat(40);
const VALID_CSP_META =
  "default-src 'none'; script-src 'self'; script-src-attr 'none'; style-src 'self'; img-src 'none'; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-src 'none'; worker-src 'none'";

function buildSpaHtml({ cspMeta = VALID_CSP_META, includeNoindex = true } = {}) {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="${cspMeta}" />
    ${includeNoindex ? '<meta name="robots" content="noindex" />' : ""}
    <title>Pick Your AI Leaderboard</title>
  </head>
  <body><div id="root"></div></body>
</html>`;
}

async function startMockLeaderboardOrigin(
  t,
  {
    commit = COMMIT_SHA,
    indexingAllowed = false,
    cspMeta = VALID_CSP_META,
    oauthScope = "",
    oauthCallbackOrigin = "https://leaderboard.pickyour.ai",
    webhookFallsBackToSpa = false,
    maxUrlBytes = 32_768,
  } = {},
) {
  const html = buildSpaHtml({ cspMeta, includeNoindex: !indexingAllowed });
  const server = createServer({ maxHeaderSize: 65_536 }, (req, res) => {
    const rawUrl = req.url ?? "/";
    if (Buffer.byteLength(rawUrl, "utf8") >= maxUrlBytes) {
      res.writeHead(414, { "content-type": "text/plain" });
      res.end("URI Too Long");
      return;
    }
    const url = new URL(rawUrl, "http://127.0.0.1");
    const path = url.pathname;

    if (path === "/version.json") {
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-cache, must-revalidate",
      });
      res.end(
        JSON.stringify({
          app: "pick-your-ai-leaderboard",
          commit,
          builtAt: "2026-12-09T12:00:00.000Z",
          apiBase: "/api/v1",
          controlsEnabled: true,
          indexingAllowed,
        }),
      );
      return;
    }

    if (["/", "/leaderboards", "/contributors", "/coverage", "/methodology", "/corrections"].includes(path)) {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-cache, must-revalidate",
        "content-security-policy": "frame-ancestors 'none'",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "cross-origin-opener-policy": "same-origin",
        "cross-origin-resource-policy": "same-origin",
        "strict-transport-security": "includeSubDomains; max-age=31536000",
      });
      res.end(html);
      return;
    }

    if (path === "/api/v1/health") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ status: "recently_reconciled", sources: [{ scopeId: "2001", state: "complete" }] }));
      return;
    }
    if (path === "/api/v1/metrics") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ metrics: [{ id: "issues_opened", name: "Issues Opened" }] }));
      return;
    }
    if (path === "/api/v1/boards") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ metric: { id: url.searchParams.get("metric") ?? "issues_opened" }, rows: [] }));
      return;
    }
    if (path === "/api/v1/contributors") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ contributors: [] }));
      return;
    }
    if (path === "/api/v1/exports") {
      res.writeHead(200, {
        "content-type": "application/json",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify({ metric: { id: "issues_opened" }, rows: [] }));
      return;
    }
    if (path === "/api/v1/updates") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        "x-accel-buffering": "no",
      });
      res.write('retry: 3000\n\nid: 1:snap:c1\nevent: snapshot\ndata: {"action":"refetch_snapshot"}\n\n');
      res.end();
      return;
    }

    if (path === "/controls/session") {
      res.writeHead(401, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: "authentication_required" }));
      return;
    }
    if (path === "/controls/auth/login") {
      const authorize = new URL("https://github.com/login/oauth/authorize");
      authorize.searchParams.set("client_id", "Iv23liTestApp");
      authorize.searchParams.set("redirect_uri", `${oauthCallbackOrigin}/controls/auth/callback`);
      authorize.searchParams.set("scope", oauthScope);
      authorize.searchParams.set("state", "random-state-token");
      authorize.searchParams.set("code_challenge", "pkce-challenge");
      authorize.searchParams.set("code_challenge_method", "S256");
      res.writeHead(302, {
        location: authorize.href,
        "cache-control": "no-store",
        "set-cookie": "__Host-controls_login=binding123; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600",
      });
      res.end();
      return;
    }

    if (path === "/webhooks/github") {
      if (webhookFallsBackToSpa) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }
      if (req.method === "POST") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_signature" }));
        return;
      }
      res.writeHead(405, { allow: "POST", "content-type": "application/json" });
      res.end(JSON.stringify({ error: "method_not_allowed" }));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  t.after(() => new Promise((resolveClose) => server.close(resolveClose)));
  return `http://127.0.0.1:${server.address().port}`;
}

test("verifyLiveLeaderboard validates full static, API, SSE, OAuth, webhook, and Cloudflare 32KB URL ceiling contract", async (t) => {
  const baseUrl = await startMockLeaderboardOrigin(t, { maxUrlBytes: 32_768 });
  const accessSecret = "cf-access-secret-must-never-leak-123456";

  // Rejects non-HTTPS origin without explicit local test opt-in
  await assert.rejects(
    () => verifyLiveLeaderboard({ baseUrl }),
    (err) => err instanceof ReadbackError && err.code === "invalid_base_url",
  );

  const receipt = await verifyLiveLeaderboard({
    baseUrl,
    expectedSha: COMMIT_SHA,
    expectedOauthCallback: "https://leaderboard.pickyour.ai/controls/auth/callback",
    cfAccessClientId: "cf-client-id.access",
    cfAccessClientSecret: accessSecret,
    allowLocalHttp: true,
    verifyTls: false,
  });

  assert.equal(receipt.schemaVersion, READBACK_RECEIPT_SCHEMA);
  assert.equal(receipt.passed, true, `Unexpected failed checks: ${JSON.stringify(receipt.failedChecks)}`);
  assert.deepEqual(receipt.failedChecks, []);
  assert.equal(receipt.urlCeiling.classification, "cloudflare_32kb_ceiling_observed");
  assert.equal(receipt.urlCeiling.firstRejectedStatus, 414);
  assert.ok(receipt.urlCeiling.maxAcceptedRequestTargetBytes >= 28_672);
  assert.ok(receipt.urlCeiling.firstRejectedRequestTargetBytes >= 32_768);
  assert.ok(!JSON.stringify(receipt).includes(accessSecret));
});

test("verifyLiveLeaderboard catches webhook SPA fallback, non-empty OAuth scope, SHA mismatch, and tampered meta CSP", async (t) => {
  const badUrl = await startMockLeaderboardOrigin(t, {
    commit: "b".repeat(40),
    oauthScope: "read:user",
    webhookFallsBackToSpa: true,
    cspMeta: "default-src *; script-src 'unsafe-inline'",
  });

  const receipt = await verifyLiveLeaderboard({
    baseUrl: badUrl,
    expectedSha: COMMIT_SHA,
    expectedOauthCallback: "https://leaderboard.pickyour.ai/controls/auth/callback",
    allowLocalHttp: true,
    verifyTls: false,
  });

  assert.equal(receipt.passed, false);
  assert.ok(receipt.failedChecks.includes("version_json"));
  assert.ok(receipt.failedChecks.includes("embedded_meta_csp"));
  assert.ok(receipt.failedChecks.includes("controls_auth_login_redirect"));
  assert.ok(receipt.failedChecks.includes("webhooks_github_unsigned_rejected"));
});

test("buildUrlLengthProbePath matches apps/service canonical public-scope contract up to 40 KiB against real createService()", async (t) => {
  for (const size of [2048, 8192, 16384, 31744, 32768, 40960]) {
    const probePath = buildUrlLengthProbePath("pr_merged", size);
    const bytes = Buffer.byteLength(probePath, "utf8");
    assert.ok(bytes >= size - 2 && bytes <= size + 2, `Expected ~${size} bytes, got ${bytes}`);
    const parsed = new URL(probePath, "https://leaderboard.pickyour.ai");
    assert.equal(parsed.searchParams.getAll("project").length, 1);
    assert.equal(parsed.searchParams.get("context"), "current");
    const ids = parsed.searchParams.get("project").split(",");
    assert.ok(ids.length >= 1 && ids.length <= 100);
    assert.equal(new Set(ids).size, ids.length);
    for (const id of ids) {
      assert.match(id, /^[A-Za-z0-9_=.:-]{1,128}$/);
    }
  }

  // Exercise the REAL Fastify public service (`apps/service`) to confirm zero 400 invalid_query/invalid_public_scope
  // rejections and proper 503 `public_snapshot_unavailable` recognition up to 40 KiB (origin 48 KiB ceiling).
  const readFixture = scopeFixture(legacyScope);
  const service = createService({
    now: () => Date.parse("2026-10-18T00:00:00.000Z"),
    source: {
      async read(selected) {
        if (selected.projects && selected.projects.length > 0) return null;
        return structuredClone(readFixture);
      },
    },
  });
  await service.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => service.close());
  const svcPort = service.server.address().port;

  // Proxy `/api/v1/*` to the real createService() and serve static/controls/webhook fixtures locally
  const mockOrigin = await startMockLeaderboardOrigin(t, { maxUrlBytes: 65_536 });
  const proxyServer = createServer({ maxHeaderSize: 65_536 }, async (req, res) => {
    const targetBase = (req.url ?? "/").startsWith("/api/v1") ? `http://127.0.0.1:${svcPort}` : mockOrigin;
    const upstream = await fetch(`${targetBase}${req.url}`, {
      method: req.method,
      redirect: "manual",
      headers: req.headers["content-type"] ? { "content-type": req.headers["content-type"] } : undefined,
      body: req.method === "POST" ? Buffer.from("{}") : undefined,
    });
    const outHeaders = {};
    upstream.headers.forEach((value, key) => {
      if (key !== "transfer-encoding") outHeaders[key] = value;
    });
    res.writeHead(upstream.status, outHeaders);
    const body = Buffer.from(await upstream.arrayBuffer());
    res.end(body);
  });
  await new Promise((resolveListen) => proxyServer.listen(0, "127.0.0.1", resolveListen));
  t.after(() => new Promise((resolveClose) => proxyServer.close(resolveClose)));
  const proxyOrigin = `http://127.0.0.1:${proxyServer.address().port}`;

  const receipt = await verifyLiveLeaderboard({
    baseUrl: proxyOrigin,
    metric: "pr_merged",
    expectedSha: COMMIT_SHA,
    expectedOauthCallback: "https://leaderboard.pickyour.ai/controls/auth/callback",
    allowLocalHttp: true,
    verifyTls: false,
  });
  assert.equal(receipt.passed, true, `Unexpected failed checks: ${JSON.stringify(receipt.failedChecks)}`);
  assert.equal(receipt.urlCeiling.classification, "origin_48kb_ceiling_supported");
  assert.ok(receipt.urlCeiling.maxAcceptedRequestTargetBytes >= 40_960);

  // Disabling TLS verification on an https:// target must fail closed (`https_tls` fails), never fabricate a pass
  const tlsDisabledReceipt = await verifyLiveLeaderboard({
    baseUrl: "https://leaderboard.pickyour.ai",
    verifyTls: false,
    fetchImpl: () => Promise.reject(new Error("offline")),
  });
  assert.equal(tlsDisabledReceipt.passed, false);
  assert.ok(tlsDisabledReceipt.failedChecks.includes("https_tls"));

  // Placeholder CF Access headers fail closed
  await assert.rejects(
    () =>
      verifyLiveLeaderboard({
        baseUrl: proxyOrigin,
        allowLocalHttp: true,
        cfAccessClientId: "REPLACE_ME",
        cfAccessClientSecret: "secret-value-1234",
      }),
    (err) => err instanceof ReadbackError && err.code === "invalid_access_headers",
  );

  const noindexHtml = buildSpaHtml({ includeNoindex: true });
  assert.equal(verifyEmbeddedMetaCspAndRobots(noindexHtml, { apiBase: "/api/v1", indexingAllowed: false }).ok, true);
  assert.equal(verifyEmbeddedMetaCspAndRobots(noindexHtml, { apiBase: "/api/v1", indexingAllowed: true }).ok, false);
});
