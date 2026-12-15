import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  CONTROLS_MAX_BODY_BYTES,
  EDGE_ORIGIN_AUTH_HEADER,
  WEBHOOK_MAX_BODY_BYTES,
  createEdgeProxy,
  sanitizeLocationHeader,
  stripCookieDomain,
  type EdgeProxyEnv,
  type LogRecord,
} from "../src/index.ts";

const VALID_ENV: EdgeProxyEnv = {
  BACKEND_ORIGIN: "https://origin-backend.internal.example",
  EDGE_ORIGIN_SECRET: "super-secret-edge-origin-token-2026",
  ALLOWED_PUBLIC_HOST: "leaderboard.pickyour.ai",
};

interface CapturedCall {
  url: string;
  init: RequestInit;
  headers: Headers;
  bodyBytes: Uint8Array | null;
}

function makeRecorder(handler: (call: CapturedCall) => Promise<Response> | Response, upstreamTimeoutMs?: number) {
  const calls: CapturedCall[] = [];
  const logs: Array<{ level: "info" | "error"; record: LogRecord }> = [];
  const proxy = createEdgeProxy({
    fetchImpl: async (input, init = {}) => {
      const headers = new Headers(init.headers);
      let bodyBytes: Uint8Array | null = null;
      if (init.body instanceof Uint8Array) {
        bodyBytes = new Uint8Array(init.body);
      } else if (init.body instanceof ArrayBuffer) {
        bodyBytes = new Uint8Array(init.body);
      } else if (typeof init.body === "string") {
        bodyBytes = new TextEncoder().encode(init.body);
      }
      const call: CapturedCall = { url: String(input), init, headers, bodyBytes };
      calls.push(call);
      return await handler(call);
    },
    log: (level, record) => {
      logs.push({ level, record });
    },
    upstreamTimeoutMs,
  });
  return { proxy, calls, logs };
}

test("webhooks/github preserves exact unmodified raw bytes, signature headers, and injects origin-auth", async () => {
  const webhookSecret = "gh-webhook-hmac-key";
  // Deliberately non-canonical formatting + multi-byte UTF-8 + trailing CRLF.
  const rawPayload = new TextEncoder().encode('{\n  "action":  "opened",\n  "title": "café 🚀" \n}\r\n');
  const signature = `sha256=${createHmac("sha256", webhookSecret).update(rawPayload).digest("hex")}`;

  const { proxy, calls, logs } = makeRecorder((call) => {
    assert.equal(call.url, "https://origin-backend.internal.example/webhooks/github");
    assert.equal(call.init.method, "POST");
    assert.equal(call.init.redirect, "manual");
    assert.equal(call.init.cache, "no-store");
    assert.equal(call.headers.get("accept-encoding"), "identity");
    assert.equal(call.headers.get(EDGE_ORIGIN_AUTH_HEADER), VALID_ENV.EDGE_ORIGIN_SECRET);
    assert.equal(call.headers.get("x-forwarded-host"), "leaderboard.pickyour.ai");
    assert.equal(call.headers.get("x-forwarded-proto"), "https");
    assert.equal(call.headers.get("x-github-delivery"), "12345678-90ab-cdef-1234-567890abcdef");
    assert.equal(call.headers.get("x-github-event"), "issues");
    assert.equal(call.headers.get("x-hub-signature-256"), signature);
    assert.equal(call.headers.get("content-type"), "application/json");
    assert.equal(call.headers.get("cookie"), null, "cookies must not be forwarded to webhook intake");
    assert.ok(call.bodyBytes);
    assert.deepEqual(call.bodyBytes, rawPayload);
    const recomputed = `sha256=${createHmac("sha256", webhookSecret).update(call.bodyBytes).digest("hex")}`;
    assert.equal(recomputed, signature);
    return new Response(JSON.stringify({ accepted: true }), {
      status: 202,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-encoding": "gzip",
        [EDGE_ORIGIN_AUTH_HEADER]: "must-not-echo-back",
      },
    });
  });

  const res = await proxy.fetch(
    new Request("https://leaderboard.pickyour.ai/webhooks/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-delivery": "12345678-90ab-cdef-1234-567890abcdef",
        "x-github-event": "issues",
        "x-hub-signature-256": signature,
        cookie: "__Host-controls_session=should-be-stripped",
        [EDGE_ORIGIN_AUTH_HEADER]: "spoofed-client-secret",
      },
      body: rawPayload,
    }),
    VALID_ENV,
  );

  assert.equal(res.status, 202);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("content-encoding"), null, "content-encoding must be stripped to prevent double-compression");
  assert.equal(res.headers.get(EDGE_ORIGIN_AUTH_HEADER), null);
  assert.deepEqual(await res.json(), { accepted: true });
  assert.equal(calls.length, 1);

  const serializedLogs = JSON.stringify(logs);
  assert.ok(!serializedLogs.includes(VALID_ENV.EDGE_ORIGIN_SECRET!));
  assert.ok(!serializedLogs.includes(signature));
  assert.ok(!serializedLogs.includes("should-be-stripped"));
});

test("webhooks/github rejects non-POST, query strings, Content-Encoding, non-JSON, and > 1 MiB payloads while admitting exact 1 MiB", async () => {
  const { proxy, calls } = makeRecorder(() => new Response(JSON.stringify({ accepted: true }), { status: 202 }));

  for (const method of ["GET", "PUT", "DELETE", "HEAD"]) {
    const res = await proxy.fetch(new Request("https://leaderboard.pickyour.ai/webhooks/github", { method }), VALID_ENV);
    assert.equal(res.status, 405, `${method} must be rejected`);
    assert.equal(res.headers.get("allow"), "POST");
  }

  // Query string on /webhooks/github is rejected before reading body.
  const withQuery = await proxy.fetch(
    new Request("https://leaderboard.pickyour.ai/webhooks/github?foo=bar", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
    VALID_ENV,
  );
  assert.equal(withQuery.status, 404);

  // Content-Encoding and non-JSON content types are rejected with 415 before buffering.
  const compressed = await proxy.fetch(
    new Request("https://leaderboard.pickyour.ai/webhooks/github", {
      method: "POST",
      headers: { "content-type": "application/json", "content-encoding": "gzip" },
      body: "{}",
    }),
    VALID_ENV,
  );
  assert.equal(compressed.status, 415);

  const wrongType = await proxy.fetch(
    new Request("https://leaderboard.pickyour.ai/webhooks/github", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}",
    }),
    VALID_ENV,
  );
  assert.equal(wrongType.status, 415);
  assert.equal(calls.length, 0);

  // Declared Content-Length > 1 MiB fails closed before upstream fetch.
  const declaredTooLarge = await proxy.fetch(
    new Request("https://leaderboard.pickyour.ai/webhooks/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(WEBHOOK_MAX_BODY_BYTES + 1),
      },
      body: "{}",
    }),
    VALID_ENV,
  );
  assert.equal(declaredTooLarge.status, 413);
  assert.equal(calls.length, 0);

  // Streamed/chunked payload > 1 MiB without Content-Length fails closed before upstream fetch.
  const oversizedStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(600 * 1024));
      controller.enqueue(new Uint8Array(500 * 1024));
      controller.close();
    },
  });
  const streamedTooLarge = await proxy.fetch(
    new Request("https://leaderboard.pickyour.ai/webhooks/github", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: oversizedStream,
      duplex: "half",
    } as RequestInit),
    VALID_ENV,
  );
  assert.equal(streamedTooLarge.status, 413);
  assert.equal(calls.length, 0);

  // Exact 1 MiB payload succeeds.
  const exactLimit = new Uint8Array(WEBHOOK_MAX_BODY_BYTES);
  exactLimit.fill(0x61);
  const ok = await proxy.fetch(
    new Request("https://leaderboard.pickyour.ai/webhooks/github", {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: exactLimit,
    }),
    VALID_ENV,
  );
  assert.equal(ok.status, 202);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.bodyBytes?.byteLength, WEBHOOK_MAX_BODY_BYTES);
});

test("controls/* preserves OAuth 302 manual redirect, multiple __Host-* Set-Cookie headers, Cookie, Origin, X-CSRF-Token, rewrites private Location, and forces no-store", async () => {
  const { proxy, calls, logs } = makeRecorder((call) => {
    assert.equal(call.init.redirect, "manual");
    assert.equal(call.init.cache, "no-store");
    assert.equal(call.headers.get("accept-encoding"), "identity");
    assert.equal(call.headers.get(EDGE_ORIGIN_AUTH_HEADER), VALID_ENV.EDGE_ORIGIN_SECRET);

    if (call.url.endsWith("/controls/auth/login")) {
      const headers = new Headers({
        location: "https://github.com/login/oauth/authorize?client_id=abc&state=s1",
        "cache-control": "public, max-age=300",
      });
      headers.append("set-cookie", "__Host-controls_login=login-tok-1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600");
      return new Response(null, { status: 302, headers });
    }

    if (call.url.includes("/controls/auth/callback")) {
      assert.equal(call.headers.get("cookie"), "__Host-controls_login=login-tok-1");
      // Also verify private backend origin in Location is rewritten to canonical public host.
      const headers = new Headers({ location: "https://origin-backend.internal.example/account" });
      headers.append("set-cookie", "__Host-controls_login=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0");
      headers.append(
        "set-cookie",
        "__Host-controls_session=session-tok-2; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=900",
      );
      return new Response(null, { status: 302, headers });
    }

    if (call.url.endsWith("/controls/requests")) {
      assert.equal(call.init.method, "POST");
      assert.equal(call.headers.get("cookie"), "__Host-controls_session=session-tok-2");
      assert.equal(call.headers.get("origin"), "https://leaderboard.pickyour.ai");
      assert.equal(call.headers.get("x-csrf-token"), "csrf-token-xyz");
      assert.equal(call.headers.get("content-type"), "application/json");
      assert.equal(new TextDecoder().decode(call.bodyBytes!), '{"kind":"correction"}');
      return new Response(JSON.stringify({ receiptId: "r-1" }), {
        status: 201,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }

    throw new Error(`Unexpected URL: ${call.url}`);
  });

  // 1. OAuth login 302 passthrough without following redirect; Cache-Control forced to no-store.
  const loginRes = await proxy.fetch(new Request("https://leaderboard.pickyour.ai/controls/auth/login"), VALID_ENV);
  assert.equal(loginRes.status, 302);
  assert.equal(loginRes.headers.get("location"), "https://github.com/login/oauth/authorize?client_id=abc&state=s1");
  assert.equal(loginRes.headers.get("cache-control"), "no-store");
  assert.deepEqual(loginRes.headers.getSetCookie(), [
    "__Host-controls_login=login-tok-1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600",
  ]);

  // 2. OAuth callback preserves multiple Set-Cookie headers, rewrites private backend Location, and never logs query params.
  const cbRes = await proxy.fetch(
    new Request("https://leaderboard.pickyour.ai/controls/auth/callback?code=secret-oauth-code&state=secret-state", {
      headers: { cookie: "__Host-controls_login=login-tok-1" },
    }),
    VALID_ENV,
  );
  assert.equal(cbRes.status, 302);
  assert.equal(cbRes.headers.get("location"), "https://leaderboard.pickyour.ai/account");
  assert.equal(cbRes.headers.get("cache-control"), "no-store");
  assert.deepEqual(cbRes.headers.getSetCookie(), [
    "__Host-controls_login=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
    "__Host-controls_session=session-tok-2; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=900",
  ]);

  // 3. Authenticated mutation forwards Cookie, Origin, X-CSRF-Token, and JSON body.
  const postRes = await proxy.fetch(
    new Request("https://leaderboard.pickyour.ai/controls/requests", {
      method: "POST",
      headers: {
        cookie: "__Host-controls_session=session-tok-2",
        origin: "https://leaderboard.pickyour.ai",
        "x-csrf-token": "csrf-token-xyz",
        "content-type": "application/json",
      },
      body: '{"kind":"correction"}',
    }),
    VALID_ENV,
  );
  assert.equal(postRes.status, 201);
  assert.equal(postRes.headers.get("cache-control"), "no-store");
  assert.deepEqual(await postRes.json(), { receiptId: "r-1" });

  // 4. Unsupported methods on /controls/* and oversized Content-Length with null body are rejected before backend.
  const badMethod = await proxy.fetch(
    new Request("https://leaderboard.pickyour.ai/controls/requests", { method: "DELETE" }),
    VALID_ENV,
  );
  assert.equal(badMethod.status, 405);
  assert.equal(badMethod.headers.get("allow"), "GET, POST");

  const oversizedNullBody = await proxy.fetch(
    new Request("https://leaderboard.pickyour.ai/controls/requests", {
      method: "POST",
      headers: { "content-length": String(CONTROLS_MAX_BODY_BYTES + 1) },
    }),
    VALID_ENV,
  );
  assert.equal(oversizedNullBody.status, 413);
  assert.equal(calls.length, 3);

  // Verify PII/secret safety of structured logs.
  const serializedLogs = JSON.stringify(logs);
  assert.ok(!serializedLogs.includes("secret-oauth-code"));
  assert.ok(!serializedLogs.includes("secret-state"));
  assert.ok(!serializedLogs.includes("session-tok-2"));
  assert.ok(!serializedLogs.includes("csrf-token-xyz"));
  assert.ok(!serializedLogs.includes(VALID_ENV.EDGE_ORIGIN_SECRET!));
});

test("api/v1/updates streams SSE chunks without buffering, forces no-store, and preserves Last-Event-ID", async () => {
  const encoder = new TextEncoder();
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;

  const { proxy } = makeRecorder((call) => {
    assert.equal(call.url, "https://origin-backend.internal.example/api/v1/updates?organization=Pick-Your-AI");
    assert.equal(call.headers.get("last-event-id"), "42:snap-1:v1");
    assert.equal(call.headers.get("accept-encoding"), "identity");
    assert.equal(call.headers.get("cookie"), null);
    assert.equal(call.headers.get(EDGE_ORIGIN_AUTH_HEADER), VALID_ENV.EDGE_ORIGIN_SECRET);
    assert.equal(call.init.cache, "no-store");
    assert.equal(call.init.signal, undefined, "SSE streams must not attach a short request timeout");

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
        controller.enqueue(encoder.encode("id: 43\nevent: update\ndata: {\"action\":\"refetch_snapshot\"}\n\n"));
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "public, max-age=60",
      },
    });
  });

  const res = await proxy.fetch(
    new Request("https://leaderboard.pickyour.ai/api/v1/updates?organization=Pick-Your-AI", {
      headers: {
        accept: "text/event-stream",
        "last-event-id": "42:snap-1:v1",
        cookie: "__Host-controls_session=must-not-forward",
      },
    }),
    VALID_ENV,
  );

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/event-stream; charset=utf-8");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("x-accel-buffering"), "no");
  assert.ok(res.body);

  // Confirm chunk #1 arrives immediately BEFORE upstream emits chunk #2 or closes the stream.
  const reader = res.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  assert.match(new TextDecoder().decode(first.value), /id: 43/);

  streamController!.enqueue(encoder.encode("id: 44\ndata: {\"action\":\"refetch_snapshot\"}\n\n"));
  streamController!.close();

  const second = await reader.read();
  assert.equal(second.done, false);
  assert.match(new TextDecoder().decode(second.value), /id: 44/);
  const end = await reader.read();
  assert.equal(end.done, true);
});

test("api/v1/* bypasses edge cache, enforces identity encoding, handles HEAD/304/410/101/timeout safely, and preserves Cache-Control & ETag", async () => {
  const { proxy, calls } = makeRecorder((call) => {
    assert.equal(call.init.cache, "no-store");
    assert.equal(call.headers.get("accept-encoding"), "identity");
    assert.equal(call.headers.get(EDGE_ORIGIN_AUTH_HEADER), VALID_ENV.EDGE_ORIGIN_SECRET);
    assert.equal(call.headers.get("cookie"), null);
    assert.equal(call.headers.get("authorization"), null);

    if (call.url.includes("status=101")) {
      return {
        status: 101,
        statusText: "Switching Protocols",
        headers: new Headers(),
        body: null,
      } as unknown as Response;
    }
    if (call.url.includes("timeout=1")) {
      const err = new Error("timed out");
      err.name = "TimeoutError";
      return Promise.reject(err);
    }
    if (call.init.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "content-length": "1234",
          etag: '"sha256-abc"',
          "cache-control": "public, max-age=0, must-revalidate",
        },
      });
    }
    if (call.headers.get("if-none-match") === '"sha256-abc"') {
      return new Response(null, {
        status: 304,
        headers: {
          etag: '"sha256-abc"',
          "cache-control": "public, max-age=0, must-revalidate",
        },
      });
    }
    if (call.url.includes("revoked=1")) {
      return new Response(JSON.stringify({ error: "snapshot_revoked" }), {
        status: 410,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-encoding": "br",
        etag: '"sha256-abc"',
        "cache-control": "public, max-age=0, must-revalidate",
        "set-cookie": "unexpected-public-cookie=drop-me",
      },
    });
  });

  const okRes = await proxy.fetch(
    new Request("https://leaderboard.pickyour.ai/api/v1/boards?metric=pr_merged", {
      headers: {
        "accept-encoding": "br, gzip",
        cookie: "__Host-controls_session=private",
        authorization: "Bearer should-strip",
      },
    }),
    VALID_ENV,
  );
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get("etag"), '"sha256-abc"');
  assert.equal(okRes.headers.get("cache-control"), "public, max-age=0, must-revalidate");
  assert.equal(okRes.headers.get("content-encoding"), null);
  assert.equal(okRes.headers.get("set-cookie"), null, "public API responses must never emit Set-Cookie");

  const headRes = await proxy.fetch(
    new Request("https://leaderboard.pickyour.ai/api/v1/boards?metric=pr_merged", { method: "HEAD" }),
    VALID_ENV,
  );
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("content-length"), "1234");
  assert.equal(await headRes.text(), "");

  const notModified = await proxy.fetch(
    new Request("https://leaderboard.pickyour.ai/api/v1/boards?metric=pr_merged", {
      headers: { "if-none-match": '"sha256-abc"' },
    }),
    VALID_ENV,
  );
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers.get("etag"), '"sha256-abc"');
  assert.equal(notModified.headers.get("cache-control"), "public, max-age=0, must-revalidate");
  assert.equal(await notModified.text(), "");

  const revoked = await proxy.fetch(
    new Request("https://leaderboard.pickyour.ai/api/v1/boards?revoked=1"),
    VALID_ENV,
  );
  assert.equal(revoked.status, 410);
  assert.equal(revoked.headers.get("cache-control"), "no-store");
  assert.deepEqual(await revoked.json(), { error: "snapshot_revoked" });

  // Upstream 101 must return 502 instead of throwing RangeError 500.
  const badStatus = await proxy.fetch(
    new Request("https://leaderboard.pickyour.ai/api/v1/boards?status=101"),
    VALID_ENV,
  );
  assert.equal(badStatus.status, 502);
  assert.deepEqual(await badStatus.json(), { error: "invalid_upstream_response" });

  // Upstream timeout maps cleanly to 504.
  const timedOut = await proxy.fetch(
    new Request("https://leaderboard.pickyour.ai/api/v1/boards?timeout=1"),
    VALID_ENV,
  );
  assert.equal(timedOut.status, 504);
  assert.deepEqual(await timedOut.json(), { error: "backend_timeout" });

  // Non-GET/HEAD on /api/v1/* is rejected.
  const badMethod = await proxy.fetch(
    new Request("https://leaderboard.pickyour.ai/api/v1/boards", { method: "POST", body: "{}" }),
    VALID_ENV,
  );
  assert.equal(badMethod.status, 405);
  assert.equal(badMethod.headers.get("allow"), "GET, HEAD");
  assert.equal(calls.length, 6);
});

test("rejects non-leaderboard hosts/ports, unmounted paths, encoded slash/double-slash smuggling, and unsafe backend/secret configs", async () => {
  const { proxy, calls } = makeRecorder(() => new Response("should not be reached", { status: 200 }));

  const rejectedNotFound = [
    "https://pickyour.ai/api/v1/health",
    "https://voicedemo.pickyour.ai/api/v1/health",
    "https://pickyour-leaderboard-edge.workers.dev/api/v1/health",
    "https://leaderboard.pickyour.ai:8443/api/v1/health",
    "http://leaderboard.pickyour.ai/api/v1/health",
    "https://leaderboard.pickyour.ai/",
    "https://leaderboard.pickyour.ai/leaderboards/pr_merged",
    "https://leaderboard.pickyour.ai/api/v1evil",
    "https://leaderboard.pickyour.ai/api/v2/health",
    "https://leaderboard.pickyour.ai/api/v1/../controls/session",
    "https://leaderboard.pickyour.ai/api/v1/%2e%2e/controls/session",
    "https://leaderboard.pickyour.ai/controls",
    "https://leaderboard.pickyour.ai/webhooks/github/extra",
    "https://leaderboard.pickyour.ai/webhooks/other",
  ];
  for (const url of rejectedNotFound) {
    const res = await proxy.fetch(new Request(url), VALID_ENV);
    assert.equal(res.status, 404, `expected 404 for ${url}`);
  }

  for (const traversal of [
    "https://leaderboard.pickyour.ai/api/v1//updates",
    "https://leaderboard.pickyour.ai/api/v1/%2e%2e%2fcontrols/session",
    "https://leaderboard.pickyour.ai/api/v1/%252e%252e/controls/session",
    "https://leaderboard.pickyour.ai/controls/%252e%252e/webhooks/github",
    "https://leaderboard.pickyour.ai/api/v1/%5cfoo",
    "https://leaderboard.pickyour.ai/api/v1/%00null",
    "https://leaderboard.pickyour.ai/api/v1/%0d%0ainject",
  ]) {
    const res = await proxy.fetch(new Request(traversal), VALID_ENV);
    assert.equal(res.status, 400, `expected 400 for ${traversal}`);
  }

  for (const badEnv of [
    { ...VALID_ENV, BACKEND_ORIGIN: "" },
    { ...VALID_ENV, BACKEND_ORIGIN: "http://insecure.example" },
    { ...VALID_ENV, BACKEND_ORIGIN: "https://leaderboard.pickyour.ai" },
    { ...VALID_ENV, BACKEND_ORIGIN: "https://leaderboard.pickyour.ai." },
    { ...VALID_ENV, BACKEND_ORIGIN: "https://www.leaderboard.pickyour.ai" },
    { ...VALID_ENV, BACKEND_ORIGIN: "https://localhost" },
    { ...VALID_ENV, BACKEND_ORIGIN: "https://127.0.0.1" },
    { ...VALID_ENV, BACKEND_ORIGIN: "https://169.254.169.254" },
    { ...VALID_ENV, BACKEND_ORIGIN: "https://[::1]" },
    { ...VALID_ENV, BACKEND_ORIGIN: "https://user:pass@origin.example" },
    { ...VALID_ENV, EDGE_ORIGIN_SECRET: "" },
    { ...VALID_ENV, EDGE_ORIGIN_SECRET: "bad\r\nheader" },
  ]) {
    const res = await proxy.fetch(new Request("https://leaderboard.pickyour.ai/api/v1/health"), badEnv);
    assert.equal(res.status, 503, `expected 503 for BACKEND_ORIGIN=${badEnv.BACKEND_ORIGIN}`);
  }

  assert.equal(calls.length, 0, "rejected/misconfigured requests must never contact backend");
});

test("cloudflare.config.ts enforces cf-only routing, workersDev=false, previewUrls=false, secret BACKEND_ORIGIN, and PII-safe observability", async () => {
  const configText = await readFile(new URL("../cloudflare.config.ts", import.meta.url), "utf8");
  for (const expected of [
    'from "cf/config"',
    "workersDev: false",
    "previewUrls: false",
    'compatibilityFlags: ["nodejs_compat"]',
    'pattern: "leaderboard.pickyour.ai/api/v1*"',
    'pattern: "leaderboard.pickyour.ai/controls/*"',
    'pattern: "leaderboard.pickyour.ai/webhooks/github"',
    'zone: "pickyour.ai"',
    "enabled: true",
    "redactQueryString: true",
    "traces: {",
    "EDGE_ORIGIN_SECRET: bindings.secret()",
    "BACKEND_ORIGIN: bindings.secret()",
  ]) {
    assert.ok(configText.includes(expected), `cloudflare.config.ts missing expected setting: ${expected}`);
  }
});

test("forwards the visitor address only from CF-Connecting-IP and never a client-supplied X-Forwarded-For", async () => {
  const { proxy, calls } = makeRecorder(() => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
  const routes: Array<{ path: string; init: RequestInit }> = [
    { path: "/api/v1/health", init: { method: "GET" } },
    { path: "/api/v1/updates", init: { method: "GET" } },
    { path: "/controls/session", init: { method: "GET" } },
    {
      path: "/webhooks/github",
      init: { method: "POST", body: "{}", headers: { "content-type": "application/json" } },
    },
  ];
  const cases: Array<{ cf: string | null; expected: string | null }> = [
    { cf: "203.0.113.7", expected: "203.0.113.7" },
    { cf: "2001:db8::42", expected: "2001:db8::42" },
    { cf: null, expected: null },
    { cf: "999.1.1.1", expected: null },
    { cf: "203.0.113.7, 198.51.100.9", expected: null },
    { cf: "evil.example", expected: null },
  ];

  for (const { path, init } of routes) {
    for (const { cf, expected } of cases) {
      const headers = new Headers(init.headers);
      headers.set("x-forwarded-for", "198.51.100.66");
      if (cf !== null) headers.set("cf-connecting-ip", cf);
      const res = await proxy.fetch(new Request(`https://leaderboard.pickyour.ai${path}`, { ...init, headers }), VALID_ENV);
      assert.equal(res.status, 200, `${path} with ${cf}`);
      const forwarded = calls.at(-1)!.headers.get("x-forwarded-for");
      assert.equal(forwarded, expected, `${path} with CF-Connecting-IP ${cf}`);
      assert.equal(calls.at(-1)!.headers.get("cf-connecting-ip"), null);
    }
  }
});

test("Location rewrite hides the backend host in every spelling a browser resolves to it", () => {
  const backend = new URL(VALID_ENV.BACKEND_ORIGIN!);
  const host = VALID_ENV.ALLOWED_PUBLIC_HOST!;
  const rewritten: Array<[string, string]> = [
    ["https://origin-backend.internal.example", "https://leaderboard.pickyour.ai/"],
    ["https://origin-backend.internal.example/account?x=1#top", "https://leaderboard.pickyour.ai/account?x=1#top"],
    ["https://ORIGIN-BACKEND.internal.example/account", "https://leaderboard.pickyour.ai/account"],
    ["https://origin-backend.internal.example:8443/account", "https://leaderboard.pickyour.ai/account"],
    ["http://origin-backend.internal.example/account", "https://leaderboard.pickyour.ai/account"],
    ["https://origin-backend.internal.example./account", "https://leaderboard.pickyour.ai/account"],
    ["https://Origin-Backend.Internal.Example../x", "https://leaderboard.pickyour.ai/x"],
    ["//origin-backend.internal.example/account", "https://leaderboard.pickyour.ai/account"],
    ["/\\origin-backend.internal.example/account", "https://leaderboard.pickyour.ai/account"],
  ];
  for (const [input, expected] of rewritten) {
    assert.equal(sanitizeLocationHeader(input, backend, host), expected, input);
  }
  const unchanged = [
    "/account",
    "account?next=1",
    "https://github.com/login/oauth/authorize?client_id=abc",
    "https://leaderboard.pickyour.ai/account",
  ];
  for (const input of unchanged) {
    assert.equal(sanitizeLocationHeader(input, backend, host), input, input);
  }
  assert.equal(sanitizeLocationHeader("https://origin-backend.internal.example:99999/x", backend, host), null);
});

test("forwarded controls cookies lose any Domain attribute and backend identity headers are dropped", async () => {
  const proxy = createEdgeProxy({
    fetchImpl: async () => {
      const headers = new Headers({
        server: "nginx/1.27.0 (backend-host-7)",
        via: "1.1 origin-backend.internal.example",
        "x-powered-by": "Node.js",
        "content-location": "https://Origin-Backend.internal.example/controls/session",
        "content-type": "application/json",
      });
      headers.append("set-cookie", "__Host-controls_session=abc; Path=/; HttpOnly; Secure; SameSite=Lax");
      headers.append("set-cookie", "legacy=1; Domain=origin-backend.internal.example; Path=/; Secure");
      headers.append("set-cookie", "other=2; path=/;  DOMAIN = .internal.example ;Secure");
      return new Response("{}", { status: 200, headers });
    },
    log: () => {},
  });
  const res = await proxy.fetch(new Request("https://leaderboard.pickyour.ai/controls/session"), VALID_ENV);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("server"), null);
  assert.equal(res.headers.get("via"), null);
  assert.equal(res.headers.get("x-powered-by"), null);
  assert.equal(res.headers.get("content-location"), "https://leaderboard.pickyour.ai/controls/session");
  const cookies = res.headers.getSetCookie();
  assert.deepEqual(cookies, [
    "__Host-controls_session=abc; Path=/; HttpOnly; Secure; SameSite=Lax",
    "legacy=1; Path=/; Secure",
    "other=2; path=/;Secure",
  ]);
  for (const cookie of cookies) assert.doesNotMatch(cookie, /domain/i);
  assert.equal(stripCookieDomain("a=b"), "a=b");
});
