/**
 * Internal loopback-only redacted operational diagnostics collector and HTTP server.
 *
 * Exposes ONLY:
 *   - GET /internal/health
 *   - GET /internal/metrics
 *
 * Covers the required operational readiness signals from docs/OPERATIONS_PLAN.md:
 *   - Ingestion lag (oldest pending/leased inbox delivery age)
 *   - Queue depth (pending / leased / done / quarantined counts)
 *   - Dead-letter (quarantined) and retry counts (attempts > 1)
 *   - Last successful collection & reconciliation per repository (hashed sourceKey)
 *   - Rolling public HTTP error rates (counts only; never URLs, queries, cookies, or IPs)
 */
import { createHash } from "node:crypto";
import { createServer } from "node:http";

export const DIAGNOSTICS_SCHEMA_VERSION = "leaderboard-internal-diagnostics/v1";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1"]);
const DEFAULT_ERROR_WINDOW_MS = 300_000;
const MAX_BUCKETS = 300;

function hashSource(label) {
  return createHash("sha256").update(label, "utf8").digest("hex");
}

/**
 * Rolling-window counter for public HTTP response status classes.
 * Stores strictly numeric per-second counts (zero URLs, queries, IPs, or headers).
 */
export class PublicErrorRateTracker {
  constructor({ windowMs = DEFAULT_ERROR_WINDOW_MS, now = Date.now } = {}) {
    if (!Number.isSafeInteger(windowMs) || windowMs < 1_000 || windowMs > 86_400_000) {
      throw new Error("Invalid public error-rate windowMs");
    }
    this.windowMs = windowMs;
    this.now = now;
    this.buckets = new Map();
  }

  record(statusCode) {
    if (!Number.isInteger(statusCode) || statusCode < 100 || statusCode > 599) return;
    const sec = Math.floor(this.now() / 1_000);
    let bucket = this.buckets.get(sec);
    if (!bucket) {
      bucket = { total: 0, s2xx: 0, s3xx: 0, s4xx: 0, s5xx: 0 };
      this.buckets.set(sec, bucket);
    }
    bucket.total += 1;
    if (statusCode >= 500) bucket.s5xx += 1;
    else if (statusCode >= 400) bucket.s4xx += 1;
    else if (statusCode >= 300) bucket.s3xx += 1;
    else if (statusCode >= 200) bucket.s2xx += 1;
    this.prune();
  }

  prune() {
    const cutoffSec = Math.floor((this.now() - this.windowMs) / 1_000);
    for (const sec of this.buckets.keys()) {
      if (sec < cutoffSec) this.buckets.delete(sec);
    }
    while (this.buckets.size > MAX_BUCKETS) {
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
 * tables, OperationalMonitor state, and rolling public HTTP response counters.
 */
export async function collectRedactedDiagnostics({
  db,
  monitor,
  repositories = [],
  publicErrorTracker = null,
  now = Date.now,
}) {
  const currentMs = now();

  // 1. Ingestion queue depth, retry counts, dead-letter (quarantined) counts, and oldest pending lag
  const inboxStats = {
    pending: 0,
    leased: 0,
    done: 0,
    deadLetter: 0,
    retriedDeliveries: 0,
    totalRetries: 0,
    oldestPendingAgeMs: null,
  };
  if (db && typeof db.query === "function") {
    const inboxRow = (
      await db.query(`SELECT
        COUNT(*) FILTER (WHERE state = 'pending')::integer AS pending,
        COUNT(*) FILTER (WHERE state = 'leased')::integer AS leased,
        COUNT(*) FILTER (WHERE state = 'done')::integer AS done,
        COUNT(*) FILTER (WHERE state = 'quarantined')::integer AS dead_letter,
        COUNT(*) FILTER (WHERE attempts > 1)::integer AS retried_deliveries,
        COALESCE(SUM(GREATEST(attempts - 1, 0)), 0)::integer AS total_retries,
        MIN(received_at) FILTER (WHERE state IN ('pending', 'leased')) AS oldest_pending_at
      FROM leaderboard_ingestion.inbox`)
    ).rows[0];
    if (inboxRow) {
      inboxStats.pending = Number(inboxRow.pending ?? 0);
      inboxStats.leased = Number(inboxRow.leased ?? 0);
      inboxStats.done = Number(inboxRow.done ?? 0);
      inboxStats.deadLetter = Number(inboxRow.dead_letter ?? 0);
      inboxStats.retriedDeliveries = Number(inboxRow.retried_deliveries ?? 0);
      inboxStats.totalRetries = Number(inboxRow.total_retries ?? 0);
      const oldestIso = toIsoOrNull(inboxRow.oldest_pending_at);
      if (oldestIso) {
        inboxStats.oldestPendingAgeMs = Math.max(0, currentMs - Date.parse(oldestIso));
      }
    }
  }

  // 2. Per-repository collection + reconciliation progress (hashed sourceKey, zero raw error text)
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
          repository_id,
          MAX(last_success_at) AS last_collection_success_at,
          MAX(last_success_at) FILTER (
            WHERE state = 'complete'
              AND (mode IN ('reconcile', 'audit') OR (expected_count IS NOT NULL AND expected_count = item_count))
          ) AS last_reconciliation_success_at,
          COUNT(*) FILTER (WHERE state = 'failed')::integer AS failed_runs
         FROM leaderboard_ingestion.collection_runs
         WHERE repository_id = ANY($1::bigint[])
         GROUP BY repository_id`,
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
    const publicationStatus = monitor
      ? monitor.status(monitorSource, "publication")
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
      publicationState: publicationStatus.state,
      ingestionLagMs: collectionLagMs,
      lastSuccessfulCollectionAt: runInfo.lastCollectionSuccessAt,
      lastSuccessfulReconciliationAt: runInfo.lastReconciliationSuccessAt,
      failedRuns: runInfo.failedRuns,
      revision: publicationStatus.revision ?? collectionStatus.revision ?? null,
    };
  });

  const publicHttp = publicErrorTracker
    ? publicErrorTracker.snapshot()
    : {
        windowMs: DEFAULT_ERROR_WINDOW_MS,
        totalRequests: 0,
        status2xx: 0,
        status3xx: 0,
        status4xx: 0,
        status5xx: 0,
        errorRate5xx: 0,
        errorRate4xx: 0,
      };

  const recentEvents = monitor ? monitor.internal() : [];
  const hasErrorRepo = repositoryDiagnostics.some(
    (r) => r.collectionState === "error" || r.publicationState === "error" || r.accessState === "denied",
  );
  const hasStaleRepo = repositoryDiagnostics.some(
    (r) => r.collectionState === "stale" || r.publicationState === "stale",
  );
  const status =
    hasErrorRepo || inboxStats.deadLetter > 0 || publicHttp.errorRate5xx >= 0.05
      ? "degraded"
      : hasStaleRepo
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
      done: inboxStats.done,
      deadLetter: inboxStats.deadLetter,
      retriedDeliveries: inboxStats.retriedDeliveries,
      totalRetries: inboxStats.totalRetries,
      oldestPendingAgeMs: inboxStats.oldestPendingAgeMs,
    },
    repositories: repositoryDiagnostics,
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
 * `GET /internal/health` and `GET /internal/metrics`.
 */
export function createDiagnosticsServer({ host = "127.0.0.1", port = 3004, getDiagnostics }) {
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error("Internal diagnostics server must bind loopback only (127.0.0.1 or ::1)");
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("Invalid internal diagnostics port");
  }
  if (typeof getDiagnostics !== "function") {
    throw new Error("getDiagnostics callback is required");
  }

  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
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
      const snapshot = await getDiagnostics();
      if (url.pathname === "/internal/health") {
        const body = {
          schemaVersion: snapshot.schemaVersion,
          capturedAt: snapshot.capturedAt,
          status: snapshot.status,
          queueDepth: snapshot.ingestion.queueDepth,
          deadLetter: snapshot.ingestion.deadLetter,
          oldestPendingAgeMs: snapshot.ingestion.oldestPendingAgeMs,
          repositoryCount: snapshot.repositories.length,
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
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      });
    },
  };
}
