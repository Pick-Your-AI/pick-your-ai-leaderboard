import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  FileCheckpointStore,
  GithubAppAuthError,
  GithubClientError,
  GithubReadClient,
  createGithubAppTokenProvider,
  signGithubAppJwt,
} from "../dist/index.js";

const { privateKey: rsaPrivatePem, publicKey: rsaPublicPem } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const { privateKey: ecPrivatePem } = generateKeyPairSync("ec", {
  namedCurve: "P-256",
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

test("signGithubAppJwt emits a verifiable RS256 JWT within GitHub's 10-minute window", () => {
  const fixedNow = Date.parse("2026-12-09T12:00:00.000Z");
  const jwt = signGithubAppJwt({
    appId: "123456",
    privateKey: rsaPrivatePem,
    now: () => fixedNow,
  });

  const parts = jwt.split(".");
  assert.equal(parts.length, 3);
  const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));

  assert.deepEqual(header, { alg: "RS256", typ: "JWT" });
  assert.equal(payload.iss, "123456");
  assert.equal(payload.iat, Math.floor(fixedNow / 1000) - 60);
  assert.equal(payload.exp, Math.floor(fixedNow / 1000) + 480);
  assert.ok(payload.exp - payload.iat <= 600);

  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${parts[0]}.${parts[1]}`);
  verifier.end();
  assert.equal(verifier.verify(rsaPublicPem, Buffer.from(parts[2], "base64url")), true);
});

test("signGithubAppJwt rejects non-RSA keys, invalid app IDs, and excessive JWT windows", () => {
  assert.throws(
    () => signGithubAppJwt({ appId: "123456", privateKey: ecPrivatePem }),
    (err) => err instanceof GithubAppAuthError && err.code === "invalid_github_app_private_key",
  );
  assert.throws(
    () => signGithubAppJwt({ appId: "bad app id!", privateKey: rsaPrivatePem }),
    (err) => err instanceof GithubAppAuthError && err.code === "invalid_github_app_id",
  );
  assert.throws(
    () => signGithubAppJwt({ appId: "123456", privateKey: rsaPrivatePem, lifetimeSeconds: 541, clockSkewSeconds: 60 }),
    (err) => err instanceof GithubAppAuthError && err.code === "invalid_jwt_window",
  );
});

test("createGithubAppTokenProvider enforces strict https://api.github.com origin", () => {
  for (const badOrigin of ["http://api.github.com", "https://evil.example.com", "https://api.github.com/v3"]) {
    assert.throws(
      () =>
        createGithubAppTokenProvider({
          appId: "123456",
          privateKey: rsaPrivatePem,
          apiOrigin: badOrigin,
        }),
      (err) => err instanceof GithubAppAuthError && err.code === "invalid_github_api_origin",
    );
  }
});

test("token provider caches tokens, refreshes before safety margin, deduplicates concurrent calls, and scopes repo IDs", async () => {
  let currentNow = Date.parse("2026-12-09T12:00:00.000Z");
  let exchanges = 0;
  let lastRequestBody = null;
  let lastAuthHeader = null;

  const provider = createGithubAppTokenProvider({
    appId: "998877",
    privateKey: rsaPrivatePem,
    installationIds: [42],
    repositoryIdsByInstallation: new Map([[42, [1001, 1002]]]),
    refreshMarginMs: 300_000,
    now: () => currentNow,
    fetch: async (url, init) => {
      assert.equal(url, "https://api.github.com/app/installations/42/access_tokens");
      assert.equal(init?.method, "POST");
      assert.equal(init?.redirect, "error");
      lastAuthHeader = new Headers(init?.headers).get("authorization");
      lastRequestBody = init?.body ? JSON.parse(String(init.body)) : null;
      exchanges += 1;
      const expiresAt = new Date(currentNow + 3_600_000).toISOString();
      return new Response(
        JSON.stringify({
          token: `mock-installation-token-${exchanges}-abcdef123456`,
          expires_at: expiresAt,
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    },
  });

  // Concurrent requests share one exchange (single-flight)
  const [t1, t2] = await Promise.all([provider.token("installation:42"), provider.token("installation:42")]);
  assert.equal(t1, t2);
  assert.equal(exchanges, 1);
  assert.deepEqual(lastRequestBody, { repository_ids: [1001, 1002] });
  assert.match(lastAuthHeader ?? "", /^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

  // Within cache lifetime (outside 5-minute refresh margin) -> cache hit
  currentNow += 3_000_000; // 50 minutes elapsed, 10 minutes remaining > 5-minute margin
  assert.equal(await provider.token("installation:42"), t1);
  assert.equal(exchanges, 1);

  // Inside 5-minute refresh margin -> triggers proactive refresh
  currentNow += 400_000; // 56.6 minutes elapsed, 3.3 minutes remaining < 5-minute margin
  const t3 = await provider.token("installation:42");
  assert.notEqual(t3, t1);
  assert.equal(exchanges, 2);

  // Unapproved installation fails closed with permission_denied
  await assert.rejects(
    () => provider.token("installation:999"),
    (err) => err instanceof GithubClientError && err.outcome.kind === "permission_denied",
  );
});

test("token provider handles 401 revocation on cached tokens cleanly and fails closed on persistent 401", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gh-app-auth-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let currentNow = Date.parse("2026-12-09T12:00:00.000Z");
  let mintCount = 0;
  let revokedToken = "";
  let rejectAllTokens = false;

  const baseFetch = async (url, init) => {
    const u = String(url);
    const headers = new Headers(init?.headers);
    if (u === "https://api.github.com/app/installations/7/access_tokens") {
      mintCount += 1;
      return new Response(
        JSON.stringify({
          token: `mock-minted-token-num-${mintCount}-0123456789`,
          expires_at: new Date(currentNow + 3_600_000).toISOString(),
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }
    if (u === "https://api.github.com/repos/Pick-Your-AI/example") {
      const auth = headers.get("authorization") ?? "";
      if (rejectAllTokens || auth === `Bearer ${revokedToken}`) {
        return new Response(JSON.stringify({ message: "Bad credentials" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ id: 77, full_name: "Pick-Your-AI/example", private: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  };

  const provider = createGithubAppTokenProvider({
    appId: "554433",
    privateKey: rsaPrivatePem,
    installationIds: [7],
    fetch: baseFetch,
    now: () => currentNow,
  });

  const client = new GithubReadClient({
    apiOrigin: "https://api.github.com",
    token: provider.token,
    checkpoints: new FileCheckpointStore(join(dir, "checkpoints"), {
      tombstoneDirectory: join(dir, "authority"),
    }),
    fetch: provider.createAuthAwareFetch(baseFetch),
    maxRetries: 0,
    now: () => currentNow,
  });

  // 1. Prime cache with first token
  const firstToken = await provider.token("installation:7");
  assert.equal(mintCount, 1);

  // 2. Simulate server-side early revocation of firstToken -> auth-aware fetch evicts & retries once with fresh token
  revokedToken = firstToken;
  const repo = await client.forRepository(77).rest("installation:7", "/repos/Pick-Your-AI/example");
  assert.equal(repo.id, 77);
  assert.equal(mintCount, 2);

  // 3. Simulate persistent 401 even after refresh -> fails closed with authentication_required (no infinite loop)
  rejectAllTokens = true;
  await assert.rejects(
    () => client.forRepository(77).rest("installation:7", "/repos/Pick-Your-AI/example"),
    (err) => err instanceof GithubClientError && err.outcome.kind === "authentication_required",
  );
  assert.equal(mintCount, 3);

  // 4. Explicit in-process installation revocation fails closed without even hitting network
  const beforeRevokeMints = mintCount;
  provider.revokeInstallation(7);
  await assert.rejects(
    () => provider.token("installation:7"),
    (err) => err instanceof GithubClientError && err.outcome.kind === "authentication_required",
  );
  assert.equal(mintCount, beforeRevokeMints);
});
