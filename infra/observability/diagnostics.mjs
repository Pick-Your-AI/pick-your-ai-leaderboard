/**
 * Internal loopback-only redacted operational diagnostics collector and HTTP server.
 *
 * Exposes ONLY:
 *   - GET /internal/health
 *   - GET /internal/metrics
 *
 * Covers the required operational readiness signals from docs/OPERATIONS_PLAN.md:
 *   - Ingestion lag (oldest pending/leased inbox delivery age)
 *   - Queue depth (pending / leased counts), dead-letter (quarantined) & retry counts
 *   - Last successful collection & reconciled run per repository (aligned to current access generation)
 *   - Per-scope publication status (keyed via publicationMonitorIdentity matching runtime.mjs)
 *   - Rolling public HTTP error rates (dynamically scaled bucket width up to 24h; counts only)
 */
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { publicScopeKey } from "../../packages/contracts/dist/index.js";
import { publicScopeFromTemplate } from "../../apps/pipeline/src/publication-windows.mjs";
import { publicationMonitorIdentity } from "../../apps/pipeline/src/scope-storage.mjs";

export const DIAGNOSTICS_SCHEMA_VERSION = "leaderboard-internal-diagnostics/v1";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1"]);
const DEFAULT_ERROR_WINDOW_MS = 300_000;
const MAX_BUCKETS = 300;
const DEFAULT_CACHE_TTL_MS = 1_000;

function hashSource(label) {
  return createHash("sha256").update(label, "utf8").digest("hex");
}

/**
 * Rolling-window counter for public HTTP response status classes.
 * Dynamically scales bucket width so <= 300 buckets cover any configured windowMs (1s..24h).
 * Stores strictly numeric counts (zero URLs, queries, IPs, or headers).
 */
export class PublicErrorRateTracker {
  constructor({ windowMs = DEFAULT_ERROR_WINDOW_MS, now = Date.now } = {}) {
    if (!Number.isSafeInteger(windowMs) || windowMs < 1_000 || windowMs > 86_400_000) {
      throw new Error("Invalid public error-rate windowMs");
    }
    this.windowMs = windowMs;
    this.bucketMs = Math.max(1_000, Math.ceil(windowMs / MAX_BUCKETS));
    this.now = now;
    this.buckets = new Map();
  }

  record(statusCode) {
    if (!Number.isInteger(statusCode) || statusCode < 100 || statusCode > 599) return;
    const slot = Math.floor(this.now() / this.bucketMs);
    let bucket = this.buckets.get(slot);
    if (!bucket) {
      bucket = { total: 0, s2xx: 0, s3xx: 0, s4xx: 0, s5xx: 0 };
      this.buckets.set(slot, bucket);
    }
    bucket.total += 1;
    if (statusCode >= 500) bucket.s5xx += 1;
    else if (statusCode >= 400) bucket.s4xx += 1;
    else if (statusCode >= 300) bucket.s3xx += 1;
    else if (statusCode >= 200) bucket.s2xx += 1;
    this.prune();
  }

  prune() {
    const cutoffSlot = Math.floor((this.now() - this.windowMs) / this.bucketMs);
    for (const slot of this.buckets.keys()) {
      if (slot < cutoffSlot) this.buckets.delete(slot);
    }
    while (this.buckets.size > MAX_BUCKETS + 1) {
      this.buckets.delete(this.buckets.keys().next().value);
    }
  }

  snapshot() {
    this.prune();
    let total = 0;
    let status2xx = 0;
    let status3xx = 0;
    let status4xx = 0;
    let status5xx = 0;
    for (const bucket of this.buckets.values()) {
      total += bucket.total;
      status2xx += bucket.s2xx;
      status3xx += bucket.s3xx;
      status4xx += bucket.s4xx;
      status5xx += bucket.s5xx;
    }
    return {
      windowMs: this.windowMs,
      bucketMs: this.bucketMs,
      totalRequests: total,
      status2xx,
      status3xx,
      status4xx,
      status5xx,
      errorRate5xx: total > 0 ? Number((status5xx / total).toFixed(6)) : 0,
      errorRate4xx: total > 0 ? Number((status4xx / total).toFixed(6)) : 0,
    };
  }
}

function toIsoOrNull(value) {
  if (value === null || value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Collects a sanitized internal operational snapshot across PostgreSQL inbox/collection
 * tables, OperationalMonitor (both per-repo collection and per-scope publication), and
 * rolling public HTTP response counters.
 */
export async function collectRedactedDiagnostics({
  db,
  monitor,
  repositories = [],
  scopes = [],
  publicErrorTracker = null,
  now = Date.now,
}) {
  const currentMs = now();

  // 1. Ingestion queue depth (uses indexed partial predicate state IN ('pending', 'leased'))
  //    plus dead-letter (quarantined) and retry counts.
  const inboxStats = {
    pending: 0,
    leased: 0,
    deadLetter: 0,
    retriedDeliveries: 0,
    totalRetries: 0,
    oldestPendingAgeMs: null,
  };
  if (db && typeof db.query === "function") {
    const activeRow = (
      await db.query(`SELECT
        COUNT(*) FILTER (WHERE state = 'pending')::integer AS pending,
        COUNT(*) FILTER (WHERE state = 'leased')::integer AS leased,
        MIN(received_at) AS oldest_pending_at
      FROM leaderboard_ingestion.inbox
      WHERE state IN ('pending', 'leased')`)
    ).rows[0];
    if (activeRow) {
      inboxStats.pending = Number(activeRow.pending ?? 0);
      inboxStats.leased = Number(activeRow.leased ?? 0);
      const oldestIso = toIsoOrNull(activeRow.oldest_pending_at);
      if (oldestIso) {
        inboxStats.oldestPendingAgeMs = Math.max(0, currentMs - Date.parse(oldestIso));
      }
    }

    const failureRow = (
      await db.query(`SELECT
        COUNT(*) FILTER (WHERE state = 'quarantined')::integer AS dead_letter,
        COUNT(*) FILTER (WHERE attempts > 1)::integer AS retried_deliveries,
        COALESCE(SUM(GREATEST(attempts - 1, 0)), 0)::integer AS total_retries
      FROM leaderboard_ingestion.inbox
      WHERE state = 'quarantined' OR attempts > 1`)
    ).rows[0];
    if (failureRow) {
      inboxStats.deadLetter = Number(failureRow.dead_letter ?? 0);
      inboxStats.retriedDeliveries = Number(failureRow.retried_deliveries ?? 0);
      inboxStats.totalRetries = Number(failureRow.total_retries ?? 0);
    }
  }

  // 2. Per-repository collection & reconciliation progress pinned to current repository_access.generation
  const repoIds = repositories.map((repo) => repo.id);
  const accessByRepo = new Map();
  const runsByRepo = new Map();
  if (db && typeof db.query === "function" && repoIds.length > 0) {
    const accessRows = (
      await db.query(
        `SELECT repository_id, state
         FROM leaderboard_ingestion.repository_access
         WHERE repository_id = ANY($1::bigint[])`,
        [repoIds],
      )
    ).rows;
    for (const row of accessRows) {
      accessByRepo.set(Number(row.repository_id), String(row.state));
    }

    const runRows = (
      await db.query(
        `SELECT
          run.repository_id,
          MAX(run.last_success_at) FILTER (WHERE run.state = 'complete') AS last_collection_success_at,
          MAX(run.last_success_at) FILTER (
            WHERE run.state = 'complete'
              AND run.expected_count IS NOT NULL
              AND run.expected_count = run.item_count
          ) AS last_reconciliation_success_at,
          COUNT(*) FILTER (WHERE run.state = 'failed')::integer AS failed_runs
         FROM leaderboard_ingestion.collection_runs AS run
         JOIN leaderboard_ingestion.repository_access AS access
           ON access.repository_id = run.repository_id
          AND access.generation = run.access_generation
         WHERE run.repository_id = ANY($1::bigint[])
         GROUP BY run.repository_id`,
        [repoIds],
      )
    ).rows;
    for (const row of runRows) {
      runsByRepo.set(Number(row.repository_id), {
        lastCollectionSuccessAt: toIsoOrNull(row.last_collection_success_at),
        lastReconciliationSuccessAt: toIsoOrNull(row.last_reconciliation_success_at),
        failedRuns: Number(row.failed_runs ?? 0),
      });
    }
  }

  const repositoryDiagnostics = repositories.map((repo) => {
    const monitorSource = `repository:${repo.id}`;
    const collectionStatus = monitor
      ? monitor.status(monitorSource, "collection")
      : { state: "unknown", lagMs: null, revision: null };
    const runInfo = runsByRepo.get(repo.id) ?? {
      lastCollectionSuccessAt: null,
      lastReconciliationSuccessAt: null,
      failedRuns: 0,
    };
    const collectionLagMs =
      collectionStatus.lagMs !== null
        ? collectionStatus.lagMs
        : runInfo.lastCollectionSuccessAt
          ? Math.max(0, currentMs - Date.parse(runInfo.lastCollectionSuccessAt))
          : null;
    return {
      sourceKey: hashSource(monitorSource),
      repositoryId: repo.id,
      accessState: accessByRepo.get(repo.id) ?? "unknown",
      collectionState: collectionStatus.state,
      ingestionLagMs: collectionLagMs,
      lastSuccessfulCollectionAt: runInfo.lastCollectionSuccessAt,
      lastSuccessfulReconciliationAt: runInfo.lastReconciliationSuccessAt,
      failedRuns: runInfo.failedRuns,
      revision: collectionStatus.revision ?? null,
    };
  });

  // 3. Per-scope publication status using the exact monitor identity runtime.mjs writes
  const publicationDiagnostics = [];
  const seenScopeIds = new Set();
  for (const template of scopes) {
    try {
      const canonical = publicScopeFromTemplate(template);
      const monitorId = publicationMonitorIdentity(publicScopeKey(canonical));
      if (seenScopeIds.has(monitorId)) continue;
      seenScopeIds.add(monitorId);
      const pubStatus = monitor
        ? monitor.status(monitorId, "publication")
        : { state: "unknown", lagMs: null, revision: null };
      publicationDiagnostics.push({
        scopeKeyHash: hashSource(monitorId),
        period: template?.period ?? null,
        state: pubStatus.state,
        lagMs: pubStatus.lagMs,
        revision: pubStatus.revision,
      });
    } catch {
      // Skip malformed scope templates defensively; host-config already validates them at startup.
    }
  }

  const publicHttp = publicErrorTracker
    ? publicErrorTracker.snapshot()
    : {
        windowMs: DEFAULT_ERROR_WINDOW_MS,
        bucketMs: 1_000,
        totalRequests: 0,
        status2xx: 0,
        status3xx: 0,
        status4xx: 0,
        status5xx: 0,
        errorRate5xx: 0,
        errorRate4xx: 0,
      };

  const recentEvents = monitor ? monitor.internal() : [];
  // repository_access.state uses ('public', 'unavailable', 'excluded', 'onboarding') per 003_collection.up.sql.
  // 'excluded' is an intentional terminal state (matching source-health.mjs & reconciliation-progress.mjs),
  // not an operational fault; only 'unavailable' or monitor collection errors degrade health.
  const hasErrorRepo = repositoryDiagnostics.some(
    (r) => r.collectionState === "error" || r.accessState === "unavailable",
  );
  const hasErrorPublication = publicationDiagnostics.some((p) => p.state === "error");
  const hasStaleRepo = repositoryDiagnostics.some((r) => r.collectionState === "stale");
  const hasStalePublication = publicationDiagnostics.some((p) => p.state === "stale");
  const status =
    hasErrorRepo || hasErrorPublication || inboxStats.deadLetter > 0 || publicHttp.errorRate5xx >= 0.05
      ? "degraded"
      : hasStaleRepo || hasStalePublication
        ? "stale"
        : "ok";

  return {
    schemaVersion: DIAGNOSTICS_SCHEMA_VERSION,
    capturedAt: new Date(currentMs).toISOString(),
    status,
    ingestion: {
      queueDepth: inboxStats.pending + inboxStats.leased,
      pending: inboxStats.pending,
      leased: inboxStats.leased,
      deadLetter: inboxStats.deadLetter,
      retriedDeliveries: inboxStats.retriedDeliveries,
      totalRetries: inboxStats.totalRetries,
      oldestPendingAgeMs: inboxStats.oldestPendingAgeMs,
    },
    repositories: repositoryDiagnostics,
    publications: publicationDiagnostics,
    publicHttp,
    monitor: {
      freshnessBudgetMs: monitor?.freshnessBudgetMs ?? null,
      alertCooldownMs: monitor?.alertCooldownMs ?? null,
      retentionMs: monitor?.retentionMs ?? null,
      retainedEvents: recentEvents.length,
      recentEvents: recentEvents.slice(-50),
    },
  };
}

/**
 * Starts a strictly loopback-only HTTP diagnostics server serving ONLY
 * `GET /internal/health` and `GET /internal/metrics`, with request coalescing
 * to protect the PostgreSQL pool from rapid scraper polling.
 */
export function createDiagnosticsServer({
  host = "127.0.0.1",
  port = 3004,
  getDiagnostics,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  now = Date.now,
}) {
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error("Internal diagnostics server must bind loopback only (127.0.0.1 or ::1)");
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("Invalid internal diagnostics port");
  }
  if (typeof getDiagnostics !== "function") {
    throw new Error("getDiagnostics callback is required");
  }

  let cachedSnapshot = null;
  let cachedAtMs = -Infinity;
  let inFlight = null;

  async function readCoalescedDiagnostics() {
    const currentMs = now();
    if (cachedSnapshot && cacheTtlMs > 0 && currentMs - cachedAtMs < cacheTtlMs) {
      return cachedSnapshot;
    }
    if (!inFlight) {
      inFlight = Promise.resolve()
        .then(() => getDiagnostics())
        .then((snap) => {
          cachedSnapshot = snap;
          cachedAtMs = now();
          return snap;
        })
        .finally(() => {
          inFlight = null;
        });
    }
    return inFlight;
  }

  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");

    let url;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "invalid_request" }));
      return;
    }

    if (url.pathname !== "/internal/health" && url.pathname !== "/internal/metrics") {
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "not_found" }));
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405, { Allow: "GET", "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "method_not_allowed" }));
      return;
    }
    try {
      const snapshot = await readCoalescedDiagnostics();
      if (url.pathname === "/internal/health") {
        const body = {
          schemaVersion: snapshot.schemaVersion,
          capturedAt: snapshot.capturedAt,
          status: snapshot.status,
          queueDepth: snapshot.ingestion.queueDepth,
          deadLetter: snapshot.ingestion.deadLetter,
          oldestPendingAgeMs: snapshot.ingestion.oldestPendingAgeMs,
          repositoryCount: snapshot.repositories.length,
          publicationCount: snapshot.publications.length,
          errorRate5xx: snapshot.publicHttp.errorRate5xx,
        };
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(snapshot));
    } catch {
      res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "diagnostics_unavailable" }));
    }
  });

  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  server.keepAliveTimeout = 4_000;

  return {
    server,
    listen() {
      return new Promise((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(port, host, () => {
          server.off("error", rejectListen);
          resolveListen(server.address());
        });
      });
    },
    close() {
      if (!server.listening) return Promise.resolve();
      return new Promise((resolveClose, rejectClose) => {
        server.closeIdleConnections?.();
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      });
    },
  };
}
