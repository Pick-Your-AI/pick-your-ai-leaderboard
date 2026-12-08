import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  CONTROLS_MAX_BODY_BYTES,
  EDGE_ORIGIN_AUTH_HEADER,
  WEBHOOK_MAX_BODY_BYTES,
  createEdgeProxy,
  type CloudflareRequestInit,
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
  init: CloudflareRequestInit;
  headers: Headers;
  bodyBytes: Uint8Array | null;
}

function makeRecorder(handler: (call: CapturedCall) => Promise<Response> | Response) {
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
    assert.deepEqual(call.init.cf, { cacheEverything: false, cacheTtl: 0 });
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
  assert.equal(res.headers.get(EDGE_ORIGIN_AUTH_HEADER), null);
  assert.deepEqual(await res.json(), { accepted: true });
  assert.equal(calls.length, 1);

  const serializedLogs = JSON.stringify(logs);
  assert.ok(!serializedLogs.includes(VALID_ENV.EDGE_ORIGIN_SECRET!));
  assert.ok(!serializedLogs.includes(signature));
  assert.ok(!serializedLogs.includes("should-be-stripped"));
});

test("webhooks/github rejects non-POST and payloads > 1 MiB (both declared and chunked) while admitting exact 1 MiB", async () => {
  const { proxy, calls } = makeRecorder(() => new Response(JSON.stringify({ accepted: true }), { status: 202 }));

  for (const method of ["GET", "PUT", "DELETE", "HEAD"]) {
    const res = await proxy.fetch(new Request("https://leaderboard.pickyour.ai/webhooks/github", { method }), VALID_ENV);
    assert.equal(res.status, 405, `${method} must be rejected`);
    assert.equal(res.headers.get("allow"), "POST");
  }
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
      headers: { "content-type": "application/json" },
      body: exactLimit,
    }),
    VALID_ENV,
  );
  assert.equal(ok.status, 202);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.bodyBytes?.byteLength, WEBHOOK_MAX_BODY_BYTES);
});

test("controls/* preserves OAuth 302 manual redirect, multiple __Host-* Set-Cookie headers, Cookie, Origin, X-CSRF-Token, and forces no-store", async () => {
  const { proxy, calls, logs } = makeRecorder((call) => {
    assert.equal(call.init.redirect, "manual");
    assert.equal(call.init.cache, "no-store");
    assert.deepEqual(call.init.cf, { cacheEverything: false, cacheTtl: 0 });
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
      const headers = new Headers({ location: "/account" });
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

  // 2. OAuth callback preserves multiple Set-Cookie headers and never logs query params (code/state).
  const cbRes = await proxy.fetch(
    new Request("https://leaderboard.pickyour.ai/controls/auth/callback?code=secret-oauth-code&state=secret-state", {
      headers: { cookie: "__Host-controls_login=login-tok-1" },
    }),
    VALID_ENV,
  );
  assert.equal(cbRes.status, 302);
  assert.equal(cbRes.headers.get("location"), "/account");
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
  assert.equal(calls.length, 3);

  // Verify PII/secret safety of structured logs.
  const serializedLogs = JSON.stringify(logs);
  assert.ok(!serializedLogs.includes("secret-oauth-code"));
  assert.ok(!serializedLogs.includes("secret-state"));
  assert.ok(!serializedLogs.includes("session-tok-2"));
  assert.ok(!serializedLogs.includes("csrf-token-xyz"));
  assert.ok(!serializedLogs.includes(VALID_ENV.EDGE_ORIGIN_SECRET!));
  assert.equal(CONTROLS_MAX_BODY_BYTES, 1024 * 1024);
});

test("api/v1/updates streams SSE chunks without buffering and preserves Last-Event-ID", async () => {
  const encoder = new TextEncoder();
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;

  const { proxy } = makeRecorder((call) => {
    assert.equal(call.url, "https://origin-backend.internal.example/api/v1/updates?organization=Pick-Your-AI");
    assert.equal(call.headers.get("last-event-id"), "42:snap-1:v1");
    assert.equal(call.headers.get("cookie"), null);
    assert.equal(call.headers.get(EDGE_ORIGIN_AUTH_HEADER), VALID_ENV.EDGE_ORIGIN_SECRET);
    assert.equal(call.init.cache, "no-store");
    assert.deepEqual(call.init.cf, { cacheEverything: false, cacheTtl: 0 });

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
        "cache-control": "no-cache",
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
  assert.equal(res.headers.get("cache-control"), "no-cache");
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

test("api/v1/* bypasses edge cache and preserves Cache-Control, ETag, If-None-Match, and status codes verbatim", async () => {
  const { proxy, calls } = makeRecorder((call) => {
    assert.equal(call.init.cache, "no-store");
    assert.deepEqual(call.init.cf, { cacheEverything: false, cacheTtl: 0 });
    assert.equal(call.headers.get(EDGE_ORIGIN_AUTH_HEADER), VALID_ENV.EDGE_ORIGIN_SECRET);
    assert.equal(call.headers.get("cookie"), null);
    assert.equal(call.headers.get("authorization"), null);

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
        etag: '"sha256-abc"',
        "cache-control": "public, max-age=0, must-revalidate",
        "set-cookie": "unexpected-public-cookie=drop-me",
      },
    });
  });

  const okRes = await proxy.fetch(
    new Request("https://leaderboard.pickyour.ai/api/v1/boards?metric=pr_merged", {
      headers: {
        cookie: "__Host-controls_session=private",
        authorization: "Bearer should-strip",
      },
    }),
    VALID_ENV,
  );
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get("etag"), '"sha256-abc"');
  assert.equal(okRes.headers.get("cache-control"), "public, max-age=0, must-revalidate");
  assert.equal(okRes.headers.get("set-cookie"), null, "public API responses must never emit Set-Cookie");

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

  // Non-GET/HEAD on /api/v1/* is rejected.
  const badMethod = await proxy.fetch(
    new Request("https://leaderboard.pickyour.ai/api/v1/boards", { method: "POST", body: "{}" }),
    VALID_ENV,
  );
  assert.equal(badMethod.status, 405);
  assert.equal(badMethod.headers.get("allow"), "GET, HEAD");
  assert.equal(calls.length, 3);
});

test("rejects non-leaderboard hosts, unmounted paths, traversal attempts, and missing backend/secret config", async () => {
  const { proxy, calls } = makeRecorder(() => new Response("should not be reached", { status: 200 }));

  const rejectedNotFound = [
    "https://pickyour.ai/api/v1/health",
    "https://voicedemo.pickyour.ai/api/v1/health",
    "https://pickyour-leaderboard-edge.workers.dev/api/v1/health",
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
    "https://leaderboard.pickyour.ai/api/v1/%252e%252e/controls/session",
    "https://leaderboard.pickyour.ai/controls/%252e%252e/webhooks/github",
    "https://leaderboard.pickyour.ai/api/v1/%5cfoo",
    "https://leaderboard.pickyour.ai/api/v1/%00null",
  ]) {
    const res = await proxy.fetch(new Request(traversal), VALID_ENV);
    assert.equal(res.status, 400, `expected 400 for ${traversal}`);
  }

  for (const badEnv of [
    { ...VALID_ENV, BACKEND_ORIGIN: "" },
    { ...VALID_ENV, BACKEND_ORIGIN: "http://insecure.example" },
    { ...VALID_ENV, BACKEND_ORIGIN: "https://leaderboard.pickyour.ai" },
    { ...VALID_ENV, BACKEND_ORIGIN: "https://user:pass@origin.example" },
    { ...VALID_ENV, EDGE_ORIGIN_SECRET: "" },
    { ...VALID_ENV, EDGE_ORIGIN_SECRET: "bad\r\nheader" },
  ]) {
    const res = await proxy.fetch(new Request("https://leaderboard.pickyour.ai/api/v1/health"), badEnv);
    assert.equal(res.status, 503);
  }

  assert.equal(calls.length, 0, "rejected/misconfigured requests must never contact backend");
});

test("cloudflare.config.ts enforces cf-only routing, workersDev=false, previewUrls=false, and PII-safe observability", async () => {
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
    "BACKEND_ORIGIN: bindings.text(",
  ]) {
    assert.ok(configText.includes(expected), `cloudflare.config.ts missing expected setting: ${expected}`);
  }
});
