import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { canonicalPublicScope, publicScopeKey } from "../../../packages/contracts/dist/index.js";
import { publicationMonitorIdentity } from "../../../apps/pipeline/src/scope-storage.mjs";
import { runProductionMigrations } from "../../db/migrate-production.mjs";
import { AlertSinkError, createAlertSink, redactAlertText, sanitizeAlertPayload } from "../alert-sink.mjs";
import { PublicErrorRateTracker, collectRedactedDiagnostics, createDiagnosticsServer } from "../diagnostics.mjs";
import { OperationalMonitor } from "../monitor.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const require = createRequire(join(REPO_ROOT, "packages/ingestion/package.json"));
const { PGlite } = require("@electric-sql/pglite");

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

test("redactAlertText and sanitizeAlertPayload strip URLs, DB URIs, emails, bearer/JWT tokens, and PEM headers", () => {
  const fakeJwt = ["eyJhbGciOiJSUzI1NiJ9", "eyJpc3MiOiIxMjM0NSJ9", "c2lnbmF0dXJlMTIzNDU2"].join(".");
  const dbUri = "postgresql://dbuser:secretPass99@db.internal:5432/leaderboard?sslmode=verify-full";
  const dirty = `Contact ops@example.org at https://internal.example.net/secret?x=1 and ${dbUri} with Bearer abcdef1234567890 and ${fakeJwt}`;
  const cleaned = redactAlertText(dirty);
  assert.ok(!cleaned.includes("ops@example.org"));
  assert.ok(!cleaned.includes("https://internal.example.net"));
  assert.ok(!cleaned.includes("secretPass99"));
  assert.ok(!cleaned.includes("postgresql://"));
  assert.ok(!cleaned.includes("abcdef1234567890"));
  assert.ok(!cleaned.includes(fakeJwt));
  assert.ok(cleaned.includes("[REDACTED_EMAIL]"));
  assert.ok(cleaned.includes("[REDACTED_URL]"));
  assert.ok(cleaned.includes("[REDACTED]"));

  // Repeated calls must remain stateless (no global regex lastIndex drift)
  assert.equal(redactAlertText("https://a.example/x"), "[REDACTED_URL]");
  assert.equal(redactAlertText("https://b.example/y"), "[REDACTED_URL]");

  const sourceKey = createHash("sha256").update("repository:2001").digest("hex");
  const payload = sanitizeAlertPayload({
    at: Date.parse("2026-12-09T12:00:00.000Z"),
    sourceKey,
    stage: "collection",
    state: "failure",
    code: "source_unavailable",
    traceId: "trace-001",
    revision: "rev-1",
    message: `Failure contacting https://api.github.com/repos/private ${dbUri} ops@example.org`,
    extraSecretField: "must-never-survive-projection",
  });
  const serialized = JSON.stringify(payload);
  assert.ok(!serialized.includes("must-never-survive-projection"));
  assert.ok(!serialized.includes("https://api.github.com"));
  assert.ok(!serialized.includes("secretPass99"));
  assert.ok(!serialized.includes("ops@example.org"));
  assert.equal(payload.sourceKey, sourceKey);
});

test("createAlertSink webhook delivers redacted JSON alerts, validates acknowledgement receipts, and fails closed on errors", async (t) => {
  const received = [];
  let responseMode = "json_receipt";
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({
      method: req.method,
      auth: req.headers.authorization,
      trace: req.headers["x-leaderboard-alert-trace"],
      body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
    });
    if (responseMode === "json_receipt") {
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ receiptId: "ack-webhook-001" }));
      return;
    }
    if (responseMode === "header_receipt") {
      res.writeHead(200, { "x-alert-receipt-id": "ack-header-002" });
      res.end("ok");
      return;
    }
    if (responseMode === "missing_receipt") {
      // Generic proxy x-request-id must NOT be accepted as an explicit alert acknowledgement receipt
      res.writeHead(200, { "content-type": "application/json", "x-request-id": "proxy-req-999" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "unavailable" }));
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  t.after(() => new Promise((resolveClose) => server.close(resolveClose)));
  const addr = server.address();
  const endpointUrl = `http://127.0.0.1:${addr.port}/alerts`;

  // Rejects non-HTTPS endpoint without explicit local test opt-in, and invalid environment labels eagerly
  assert.throws(
    () => createAlertSink({ kind: "webhook", endpointUrl }),
    (err) => err instanceof AlertSinkError && err.code === "invalid_alert_endpoint",
  );
  assert.throws(
    () => createAlertSink({ kind: "webhook", endpointUrl, environment: "Production", allowLoopbackHttp: true }),
    (err) => err instanceof AlertSinkError && err.code === "invalid_alert_config",
  );

  const sink = createAlertSink({
    kind: "webhook",
    endpointUrl,
    authToken: "approved-alert-sink-token-012345",
    environment: "staging",
    allowLoopbackHttp: true,
  });

  let nowMs = Date.parse("2026-12-09T12:00:00.000Z");
  const monitor = new OperationalMonitor({
    now: () => nowMs,
    freshnessBudgetMs: 60_000,
    alertCooldownMs: 30_000,
    retentionMs: 300_000,
    sink,
  });

  // 1. JSON body receipt acknowledged -> delivered
  const r1 = await monitor.failure({
    source: "repository:2001",
    stage: "collection",
    code: "source_unavailable",
    traceId: "trace-a1",
  });
  assert.equal(r1.state, "delivered");
  assert.equal(r1.receiptId, "ack-webhook-001");
  assert.equal(received[0].auth, "Bearer approved-alert-sink-token-012345");
  assert.equal(received[0].body.environment, "staging");
  assert.ok(!JSON.stringify(received[0].body).includes("repository:2001"));

  // 2. Header receipt acknowledged on another failure code -> delivered
  responseMode = "header_receipt";
  const r2 = await monitor.failure({
    source: "repository:2001",
    stage: "publication",
    code: "publication_failed",
    traceId: "trace-a2",
  });
  assert.equal(r2.state, "delivered");
  assert.equal(r2.receiptId, "ack-header-002");

  // 3. Missing receipt ID -> never fabricates delivery
  responseMode = "missing_receipt";
  const r3 = await monitor.failure({
    source: "repository:2002",
    stage: "collection",
    code: "permission_revoked",
    traceId: "trace-a3",
  });
  assert.equal(r3.state, "undelivered");
  assert.equal(r3.reason, "destination_did_not_acknowledge");

  // 4. Remote HTTP 503 -> undelivered
  responseMode = "error_503";
  const r4 = await monitor.failure({
    source: "repository:2003",
    stage: "recovery",
    code: "restore_failed",
    traceId: "trace-a4",
  });
  assert.equal(r4.state, "undelivered");
});

test("createAlertSink email adapter redacts payloads and requires acknowledged transport receipt", async () => {
  const sent = [];
  const sink = createAlertSink({
    kind: "email",
    fromAddress: "alerts@leaderboard.example",
    toAddress: "oncall@leaderboard.example",
    environment: "production",
    sendEmail: async (mail) => {
      sent.push(mail);
      return { accepted: true, id: "smtp-msg-991" };
    },
  });

  const monitor = new OperationalMonitor({
    freshnessBudgetMs: 60_000,
    alertCooldownMs: 30_000,
    retentionMs: 300_000,
    sink,
  });
  const receipt = await monitor.failure({
    source: "repository:4001",
    stage: "collection",
    code: "schema_changed",
    traceId: "trace-mail-1",
  });
  assert.equal(receipt.state, "delivered");
  assert.equal(receipt.receiptId, "smtp-msg-991");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "oncall@leaderboard.example");
  assert.ok(!sent[0].text.includes("repository:4001"));
  assert.match(sent[0].subject, /schema_changed/);
});

test("collectRedactedDiagnostics and loopback diagnostics server expose ingestion lag, queue depth, dead-letters, per-repo reconciliation, and public error rates", async (t) => {
  const engine = new PGlite();
  t.after(() => engine.close());
  const db = createPgliteAdapter(engine);
  await runProductionMigrations({ db, apply: true, log: () => {} });

  const nowMs = Date.parse("2026-12-09T12:10:00.000Z");
  // Seed inbox: 1 pending (5m old), 1 retried done (attempts=3), 1 quarantined dead-letter
  await db.query(
    `INSERT INTO leaderboard_ingestion.inbox (delivery_id, body_hash, envelope, received_at, state, attempts, reason_code)
     VALUES
       ('00000000-0000-4000-8000-000000000001', $1, '{}'::jsonb, '2026-12-09T12:05:00.000Z', 'pending', 1, NULL),
       ('00000000-0000-4000-8000-000000000002', $1, '{}'::jsonb, '2026-12-09T12:02:00.000Z', 'done', 3, NULL),
       ('00000000-0000-4000-8000-000000000003', $1, '{}'::jsonb, '2026-12-09T12:01:00.000Z', 'quarantined', 5, 'bad_payload')`,
    ["a".repeat(64)],
  );

  // Seed repository_access and collection_runs (1 completed reconciliation)
  await db.query(
    `INSERT INTO leaderboard_ingestion.repository_access (repository_id, installation_id, state, generation)
     VALUES (2001, 77, 'public', 1)`,
  );
  await db.query(
    `INSERT INTO leaderboard_ingestion.collection_runs
      (run_id, repository_id, family, mode, state, access_generation, since_at, until_at, page_count, item_count, expected_count, last_success_at, attempted_at)
     VALUES
      ('rc-test-1', 2001, 'issues', 'reconcile', 'complete', 1, '2026-12-09T11:00:00.000Z', '2026-12-09T12:00:00.000Z', 1, 10, 10, '2026-12-09T12:08:00.000Z', '2026-12-09T12:08:00.000Z')`,
  );

  const defaultScope = canonicalPublicScope({
    organization: "Pick-Your-AI",
    repository: null,
    workstream: null,
    start: null,
    end: null,
  });
  const monitor = new OperationalMonitor({
    now: () => nowMs,
    freshnessBudgetMs: 300_000,
    alertCooldownMs: 60_000,
    retentionMs: 600_000,
  });
  monitor.success({ source: "repository:2001", stage: "collection", latencyMs: 120, revision: "snap-1" });
  monitor.success({
    source: publicationMonitorIdentity(publicScopeKey(defaultScope)),
    stage: "publication",
    latencyMs: 40,
    revision: "snap-1",
  });

  // Dynamic bucket scaling supports full 24h windows without exceeding bucket cap
  const dayTracker = new PublicErrorRateTracker({ windowMs: 86_400_000, now: () => nowMs });
  dayTracker.record(500);
  assert.equal(dayTracker.snapshot().status5xx, 1);

  const errorTracker = new PublicErrorRateTracker({ windowMs: 300_000, now: () => nowMs });
  errorTracker.record(200);
  errorTracker.record(200);
  errorTracker.record(404);
  errorTracker.record(503);

  // Non-loopback bind rejected
  assert.throws(
    () => createDiagnosticsServer({ host: "0.0.0.0", port: 0, getDiagnostics: async () => ({}) }),
    /loopback only/,
  );

  const diagServer = createDiagnosticsServer({
    host: "127.0.0.1",
    port: 0,
    cacheTtlMs: 0,
    getDiagnostics: () =>
      collectRedactedDiagnostics({
        db,
        monitor,
        repositories: [{ id: 2001, slug: "Pick-Your-AI/pick-your-ai-leaderboard" }],
        scopes: [defaultScope],
        publicErrorTracker: errorTracker,
        now: () => nowMs,
      }),
  });
  const addr = await diagServer.listen();
  t.after(() => diagServer.close());

  const base = `http://127.0.0.1:${addr.port}`;
  const healthRes = await fetch(`${base}/internal/health`);
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers.get("cache-control"), "no-store");
  const health = await healthRes.json();
  assert.equal(health.status, "degraded"); // deadLetter = 1 and errorRate5xx = 0.25
  assert.equal(health.queueDepth, 1);
  assert.equal(health.deadLetter, 1);
  assert.equal(health.oldestPendingAgeMs, 300_000);

  const metricsRes = await fetch(`${base}/internal/metrics`);
  assert.equal(metricsRes.status, 200);
  const metrics = await metricsRes.json();
  assert.equal(metrics.ingestion.retriedDeliveries, 2);
  assert.equal(metrics.ingestion.totalRetries, 6);
  assert.equal(metrics.publicHttp.totalRequests, 4);
  assert.equal(metrics.publicHttp.status5xx, 1);
  assert.equal(metrics.publicHttp.errorRate5xx, 0.25);
  assert.equal(metrics.repositories.length, 1);
  assert.equal(metrics.repositories[0].repositoryId, 2001);
  assert.equal(metrics.repositories[0].lastSuccessfulReconciliationAt, "2026-12-09T12:08:00.000Z");
  assert.equal(metrics.publications.length, 1);
  assert.equal(metrics.publications[0].state, "fresh");
  assert.ok(!JSON.stringify(metrics).includes("Pick-Your-AI/pick-your-ai-leaderboard"));
  assert.ok(!JSON.stringify(metrics).includes("bad_payload"));

  // Unavailable repository_access degrades diagnostics even when queue & error rates are clean,
  // whereas intentional terminal state 'excluded' remains benign (status === 'ok').
  await db.query(`DELETE FROM leaderboard_ingestion.inbox`);
  await db.query(`UPDATE leaderboard_ingestion.repository_access SET state = 'unavailable' WHERE repository_id = 2001`);
  const cleanTracker = new PublicErrorRateTracker({ windowMs: 300_000, now: () => nowMs });
  const degradedSnap = await collectRedactedDiagnostics({
    db,
    monitor,
    repositories: [{ id: 2001 }],
    scopes: [defaultScope],
    publicErrorTracker: cleanTracker,
    now: () => nowMs,
  });
  assert.equal(degradedSnap.status, "degraded");
  assert.equal(degradedSnap.repositories[0].accessState, "unavailable");

  await db.query(`UPDATE leaderboard_ingestion.repository_access SET state = 'excluded' WHERE repository_id = 2001`);
  const excludedSnap = await collectRedactedDiagnostics({
    db,
    monitor,
    repositories: [{ id: 2001 }],
    scopes: [defaultScope],
    publicErrorTracker: cleanTracker,
    now: () => nowMs,
  });
  assert.equal(excludedSnap.status, "ok");
  assert.equal(excludedSnap.repositories[0].accessState, "excluded");

  // Unknown paths return 404, non-GET returns 405, and malformed target returns 400 without crashing
  assert.equal((await fetch(`${base}/unknown`)).status, 404);
  assert.equal((await fetch(`${base}/internal/health`, { method: "POST" })).status, 405);
  const badStatus = await new Promise((resolveStatus, rejectStatus) => {
    const sock = createConnection({ host: "127.0.0.1", port: addr.port }, () => {
      sock.write("GET http://[invalid HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
    });
    let raw = "";
    sock.on("data", (chunk) => {
      raw += chunk.toString("latin1");
    });
    sock.on("end", () => resolveStatus(Number(raw.split(" ")[1])));
    sock.on("error", rejectStatus);
  });
  assert.equal(badStatus, 400);
});
