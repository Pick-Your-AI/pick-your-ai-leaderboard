import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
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
        "strict-transport-security": "max-age=31536000",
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

test("buildUrlLengthProbePath generates valid bounded probe paths up to 48 KiB and verifyEmbeddedMetaCspAndRobots detects indexing drift", () => {
  const p32k = buildUrlLengthProbePath("issues_opened", 32_768);
  assert.ok(Buffer.byteLength(p32k, "utf8") >= 32_000);
  const p48k = buildUrlLengthProbePath("issues_opened", 49_152);
  assert.ok(Buffer.byteLength(p48k, "utf8") >= 48_000);

  const noindexHtml = buildSpaHtml({ includeNoindex: true });
  assert.equal(verifyEmbeddedMetaCspAndRobots(noindexHtml, { apiBase: "/api/v1", indexingAllowed: false }).ok, true);
  assert.equal(verifyEmbeddedMetaCspAndRobots(noindexHtml, { apiBase: "/api/v1", indexingAllowed: true }).ok, false);
});
