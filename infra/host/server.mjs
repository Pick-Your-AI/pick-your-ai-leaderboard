#!/usr/bin/env node
/**
 * Unified single-process protected production host for Pick Your AI Leaderboard (issue #48).
 *
 * Architectural invariants (docs/hosting-architecture.md):
 *   - Runs ONE Node.js 24 process sharing ControlStore (synchronous node:sqlite) and
 *     FileCheckpointStore (in-process serialization locks).
 *   - Fails closed on missing/invalid config, secrets, approval receipts, or 0600/0700 paths.
 *   - Binds public (127.0.0.1:3001), controls (127.0.0.1:3002), and webhook (127.0.0.1:3003)
 *     loopback HTTP listeners behind local nginx + Cloudflare edge proxy.
 *   - Runs a bounded non-overlapping collection/reconciliation loop in the same process.
 *   - On SIGTERM/SIGINT: stops accepting new work, drains in-flight collection + HTTP requests
 *     via runtime.stop(), and only after clean drain closes ControlStore and pg.Pool.
 */
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  createGithubCollectionSource,
  createPipeline,
  loadPipelineComponents,
} from "../../apps/pipeline/src/index.mjs";
import { githubOAuthProvider } from "../../apps/controls/src/github.mjs";
import { ControlError } from "../../apps/controls/src/store.mjs";
import { OperationalMonitor } from "../observability/monitor.mjs";
import { createAlertSink } from "../observability/alert-sink.mjs";
import {
  PublicErrorRateTracker,
  collectRedactedDiagnostics,
  createDiagnosticsServer,
} from "../observability/diagnostics.mjs";
import { loadHostRuntimeSettings } from "./host-config.mjs";

const SOURCE_RECEIPT_TTL_MS = 300_000;

const CAPABILITY_REQUIRED_PERMISSIONS = Object.freeze({
  issues: Object.freeze(["metadata", "issues"]),
  pull_requests: Object.freeze(["metadata", "pull_requests"]),
  comments: Object.freeze(["metadata", "issues"]),
  commits: Object.freeze(["metadata", "contents"]),
  releases: Object.freeze(["metadata", "contents"]),
  timelines: Object.freeze(["metadata", "issues"]),
  reviews: Object.freeze(["metadata", "pull_requests"]),
  discussions: Object.freeze(["metadata", "discussions"]),
  project_current: Object.freeze(["metadata", "organization_projects"]),
  project_history: Object.freeze(["metadata", "organization_projects"]),
  issue_field_history: Object.freeze(["metadata", "issues"]),
  content_edits: Object.freeze(["metadata", "issues"]),
  relationships: Object.freeze(["metadata", "issues"]),
});

/**
 * Builds the privileged sourceVerifier callback for controls configuration proposals.
 * Verifies every requested repository live via probeRepository (requiring public visibility
 * and approved immutable ID/installationId/slug/families), verifies actual read-only GitHub App
 * token grant permissions before attesting permissionVerified, and checks metrics against
 * approvedPolicyVersions. Projects require explicit external receipts and fail closed here.
 */
export function createHostSourceVerifier({ hostConfig, probeRepository, getGrantMetadata, now = Date.now }) {
  const approvedRepos = new Map(hostConfig.pipelineConfig.repositories.map((repo) => [String(repo.id), repo]));
  const approvedPolicySet = new Set(hostConfig.approvedPolicyVersions);

  return async function verifyControlsSourceProposal({ document, digest, baseRevision }) {
    const verifiedAt = now();
    const validUntil = verifiedAt + SOURCE_RECEIPT_TTL_MS;

    const repositories = [];
    for (const requested of document.repositories) {
      const approved = approvedRepos.get(requested.id);
      if (
        !approved ||
        String(approved.installationId) !== requested.installationId ||
        approved.slug !== requested.slug
      ) {
        throw new ControlError(409, "Repository is not in approved host configuration");
      }
      if (requested.capabilities.some((cap) => !approved.families.includes(cap))) {
        throw new ControlError(409, "Requested repository capability is not approved");
      }
      const probe = await probeRepository(approved);
      if (
        probe.repositoryId !== approved.id ||
        probe.installationId !== approved.installationId ||
        probe.visibility !== "public"
      ) {
        throw new ControlError(409, "Repository public visibility verification failed");
      }

      const grant = getGrantMetadata?.();
      if (!grant || grant.repositorySelection !== "selected" || !grant.permissions) {
        throw new ControlError(409, "GitHub App installation grant metadata is unavailable or overly broad");
      }
      const permEntries = Object.entries(grant.permissions);
      if (permEntries.length === 0 || permEntries.some(([, level]) => level !== "read")) {
        throw new ControlError(409, "GitHub App installation grant must be strictly read-only");
      }
      for (const cap of requested.capabilities) {
        const requiredPerms = CAPABILITY_REQUIRED_PERMISSIONS[cap];
        if (!requiredPerms || requiredPerms.some((perm) => grant.permissions[perm] !== "read")) {
          throw new ControlError(409, "GitHub App token grant does not authorize requested capability");
        }
      }

      repositories.push({
        id: requested.id,
        installationId: requested.installationId,
        slug: requested.slug,
        approved: true,
        public: true,
        capabilities: requested.capabilities.map((cap) => ({
          id: cap,
          tested: true,
          permissionVerified: true,
          permission: "read",
          schemaVersion: hostConfig.schemaVersion,
          evidenceId: `${approved.approvalReceipt}:${cap}`,
        })),
      });
    }

    if (document.projects.length > 0) {
      throw new ControlError(409, "Project live capability verification is not enabled in this host");
    }

    const metrics = document.metrics.map((metric) => {
      const approved = approvedPolicySet.has(metric.policyVersion);
      if (!approved) {
        throw new ControlError(409, "Metric policy version is not approved");
      }
      return {
        id: metric.id,
        policyVersion: metric.policyVersion,
        policyLink: metric.policyLink,
        policyApproved: true,
        sourceTested: metric.enabled,
        evidenceId: `${hostConfig.pipelineConfig.approvalReceipt}:${metric.id}`,
      };
    });

    return {
      receiptId: `host-verify-${randomUUID()}`,
      verifiedAt,
      validUntil,
      digest,
      baseRevision,
      repositories,
      projects: [],
      metrics,
    };
  };
}

function combineSignals(left, right) {
  if (!left) return right;
  if (!right) return left;
  return AbortSignal.any([left, right]);
}

function createShutdownAwareFetch(baseFetch, shutdownSignal) {
  return (input, init) => {
    if (shutdownSignal.aborted) {
      return Promise.reject(new Error("host_shutting_down"));
    }
    const existingSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    return baseFetch(input, { ...init, signal: combineSignals(existingSignal, shutdownSignal) });
  };
}

/**
 * Constructs, wires, and starts the single-process production runtime.
 * Supports dependency injection (`db`, `githubFetch`, `oauthFetch`, `startCollector`) for
 * hermetic integration tests using PGlite + mocked GitHub HTTP endpoints.
 */
export async function createProductionHost({
  env = process.env,
  db: injectedDb = null,
  githubFetch = globalThis.fetch,
  oauthFetch = globalThis.fetch,
  alertFetch = globalThis.fetch,
  alertSink = undefined,
  startCollector = true,
  allowEphemeralPorts = false,
  now = Date.now,
  log = (msg) => console.info(msg),
  logError = (msg) => console.error(msg),
} = {}) {
  const components = await loadPipelineComponents();
  const settings = loadHostRuntimeSettings({
    env,
    components,
    skipDatabaseValidation: injectedDb !== null,
    allowEphemeralPorts,
  });

  let pool = null;
  let controlsStore = null;
  let runtime = null;
  let diagnosticsServer = null;
  let tokenProvider = null;
  let shuttingDown = false;
  let loopController = null;
  let loopPromise = null;
  let stopPromise = null;
  const shutdownController = new AbortController();

  const cleanupOnStartupFailure = async () => {
    shuttingDown = true;
    shutdownController.abort();
    try {
      if (diagnosticsServer) await diagnosticsServer.close();
    } catch {
      // Best-effort cleanup on failed startup only.
    }
    try {
      if (runtime) await runtime.stop();
    } catch {
      // Best-effort cleanup on failed startup only.
    }
    tokenProvider?.invalidateAll();
    try {
      controlsStore?.close();
    } catch {
      // Ignore already-closed SQLite handle on failed startup.
    }
    try {
      if (pool) await pool.end();
    } catch {
      // Ignore pool cleanup error on failed startup.
    }
  };

  try {
    let db;
    if (injectedDb) {
      db = injectedDb;
    } else {
      pool = new pg.Pool({
        connectionString: settings.database.connectionString,
        ssl: settings.database.ssl,
        max: settings.pgPoolMax,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 5_000,
        query_timeout: 35_000,
        statement_timeout: 30_000,
        lock_timeout: 10_000,
      });
      pool.on("error", () => {
        // Never print raw connection strings or credentials.
        logError("host: PostgreSQL pool reported an idle client error");
      });
      // Fail closed at startup if the database or required ingestion schema is unreachable.
      await pool.query("SELECT delivery_id FROM leaderboard_ingestion.inbox LIMIT 0");
      db = components.ingestion.postgresDatabase(pool);
    }

    controlsStore = new components.controls.ControlStore(settings.paths.controlsDbPath);
    const checkpoints = new components.github.FileCheckpointStore(settings.paths.checkpointsDir, {
      tombstoneDirectory: settings.paths.checkpointAuthorityDir,
    });

    const shutdownGithubFetch = createShutdownAwareFetch(githubFetch, shutdownController.signal);
    // Do NOT pass a combined multi-repo `repository_ids` array on host token exchange: GitHub rejects
    // the entire token exchange with HTTP 422 if any single repo is archived/removed. Instead, enforce
    // least privilege via GitHub's "Only select repositories" installation scope plus per-repo allowlists.
    tokenProvider = components.github.createGithubAppTokenProvider({
      appId: settings.secrets.githubAppId,
      privateKey: settings.secrets.githubAppPrivateKey,
      installationIds: [settings.hostConfig.installationId],
      fetch: shutdownGithubFetch,
      now,
    });
    const authAwareFetch = tokenProvider.createAuthAwareFetch(shutdownGithubFetch);

    const githubClient = new components.github.GithubReadClient({
      apiOrigin: "https://api.github.com",
      token: tokenProvider.token,
      checkpoints,
      fetch: authAwareFetch,
      sleep: async (ms) => {
        try {
          await delay(ms, undefined, { signal: shutdownController.signal });
        } catch {
          throw new Error("host_shutting_down");
        }
      },
      now,
    });

    const assertAuthorized = () => {
      if (shuttingDown) throw new Error("host_shutting_down");
    };

    // Dedicated probe helper for controls configuration proposal verification only.
    const controlsProbeSource = createGithubCollectionSource({
      client: githubClient,
      sourceId: settings.hostConfig.sourceId,
      repositories: settings.hostConfig.pipelineConfig.repositories,
      isSynthetic: false,
      maxPages: settings.hostConfig.collection.maxPages,
      assertAuthorized,
    });

    const oauthProvider = githubOAuthProvider({
      clientId: settings.secrets.oauthClientId,
      clientSecret: settings.secrets.oauthClientSecret,
      fetcher: oauthFetch,
    });

    const sourceVerifier = createHostSourceVerifier({
      hostConfig: settings.hostConfig,
      probeRepository: controlsProbeSource.probeRepository,
      getGrantMetadata: () => tokenProvider.getLastGrantMetadata(settings.hostConfig.sourceId),
      now,
    });

    const knownMetricIds = components.metrics.metricRegistryV1.metrics.map((metric) => metric.id);
    const expectedConfigDigest = settings.hostConfig.configDigest;
    const expectedApprovalReceipt = settings.hostConfig.pipelineConfig.approvalReceipt;
    const expectedConfigVersion = settings.hostConfig.pipelineConfig.version;
    const roleVersion = settings.hostConfig.roles.version;
    const roleActors = settings.hostConfig.roles.actors;

    const configurationAuthorityCurrent = (binding) => {
      if (shuttingDown || !binding || typeof binding !== "object") return false;
      if (binding.roleVersion !== roleVersion || binding.approverRoleVersion !== roleVersion) return false;
      const actorId = String(binding.actorId ?? "");
      const approverId = String(binding.approverId ?? "");
      if (!actorId || !approverId) return false;
      const actorRoles = roleActors.get(actorId);
      const approverRoles = roleActors.get(approverId);
      return Boolean(actorRoles?.includes("operator") && approverRoles?.includes("operator"));
    };

    const policyComparisonAuthorityCurrent = (binding) => {
      if (shuttingDown || !binding || typeof binding !== "object") return false;
      if (binding.configurationHash !== expectedConfigDigest || binding.roleVersion !== roleVersion) return false;
      const actorRoles = roleActors.get(String(binding.actorId ?? ""));
      return Boolean(actorRoles?.includes("reviewer"));
    };

    const configurationAuthorityEpoch = (binding) => {
      if (shuttingDown || !binding || typeof binding !== "object") return null;
      if (
        binding.configurationHash !== expectedConfigDigest ||
        binding.configurationVersion !== expectedConfigVersion
      ) {
        return null;
      }
      return `${roleVersion}:${expectedConfigDigest.slice(0, 16)}`;
    };

    const controlsAuthentication = {
      provider: oauthProvider,
      origin: settings.hostConfig.controlsOrigin,
      loginSuccessPath: settings.hostConfig.loginSuccessPath,
      rolesForActor: (actorId) => ({
        roles: [...(roleActors.get(String(actorId)) ?? [])],
        version: roleVersion,
      }),
      approvedPolicyVersions: [...settings.hostConfig.approvedPolicyVersions],
      knownMetricIds,
      sourceVerifier,
      configurationAuthorityCurrent,
      now,
    };

    const shutdownAlertFetch = createShutdownAwareFetch(alertFetch, shutdownController.signal);
    const resolvedAlertSink =
      alertSink ??
      (settings.secrets.alertWebhookUrl
        ? createAlertSink({
            kind: "webhook",
            endpointUrl: settings.secrets.alertWebhookUrl,
            authToken: settings.secrets.alertWebhookToken ?? undefined,
            environment: settings.environment,
            fetchImpl: shutdownAlertFetch,
          })
        : undefined);

    const monitor = new OperationalMonitor({
      now,
      freshnessBudgetMs: settings.hostConfig.observability.freshnessBudgetMs,
      alertCooldownMs: settings.hostConfig.observability.alertCooldownMs,
      retentionMs: settings.hostConfig.observability.retentionMs,
      maximumEntries: settings.hostConfig.observability.maximumEntries,
      sink: resolvedAlertSink,
    });

    const publicErrorTracker = new PublicErrorRateTracker({
      windowMs: settings.hostConfig.observability.freshnessBudgetMs,
      now,
    });

    // Keep createPipeline's built-in defaultSource (and its assertRunConfiguration-guarded probeRepository)
    // active so comments/content-edit inventories, onUnavailable, and useRestSnapshotRevisions stay wired.
    runtime = await createPipeline({
      components,
      db,
      controlsStore,
      dataMode: "public",
      config: settings.hostConfig.pipelineConfig,
      githubClient,
      sourceId: settings.hostConfig.sourceId,
      cursorSecret: settings.secrets.cursorSecret,
      webhookSecrets: [...settings.secrets.webhookSecrets],
      controlsAuthentication,
      configurationAuthorityEpoch,
      policyComparisonAuthorityCurrent,
      monitor,
      verifyConfiguration: async (candidate) => {
        if (shuttingDown) return false;
        if (!candidate || candidate.approvalReceipt !== expectedApprovalReceipt) return false;
        const candidateDigest = createHash("sha256")
          .update(components.metrics.stableJSON(candidate), "utf8")
          .digest("hex");
        return candidateDigest === expectedConfigDigest;
      },
      now: () => new Date(now()).toISOString(),
    });

    runtime.app.addHook("onResponse", (request, reply, done) => {
      // Exclude internal /healthz liveness probes so they cannot dilute public API error rates.
      const pathname = (request.url ?? "").split("?", 1)[0];
      if (pathname === "/api/v1" || pathname.startsWith("/api/v1/")) {
        publicErrorTracker.record(reply.statusCode);
      }
      done();
    });

    const pipelineAddresses = await runtime.start({
      public: { ...settings.listeners.public },
      controls: { ...settings.listeners.controls },
      webhook: { ...settings.listeners.webhook },
    });

    diagnosticsServer = createDiagnosticsServer({
      host: settings.listeners.diagnostics.host,
      port: settings.listeners.diagnostics.port,
      now,
      getDiagnostics: () =>
        collectRedactedDiagnostics({
          db,
          monitor,
          repositories: settings.hostConfig.pipelineConfig.repositories,
          scopes: settings.hostConfig.pipelineConfig.scopes,
          publicErrorTracker,
          now,
        }),
    });
    const diagnosticsAddress = await diagnosticsServer.listen();
    const addresses = {
      ...pipelineAddresses,
      diagnostics: diagnosticsAddress,
    };

    if (startCollector) {
      loopController = new AbortController();
      const { intervalMs, maxPages } = settings.hostConfig.collection;
      loopPromise = (async () => {
        while (!loopController.signal.aborted && !shuttingDown) {
          try {
            await runtime.runOnce({ maxPages });
          } catch {
            // Durable receipts preserve retry state; alert monitor on top-level cycle outage.
            logError("host: collection cycle completed with error; awaiting next interval");
            if (!shuttingDown) {
              void monitor
                .failure({
                  source: settings.hostConfig.sourceId,
                  stage: "collection",
                  code: "source_unavailable",
                  traceId: `cycle-${randomUUID().slice(0, 16)}`,
                })
                .catch(() => undefined);
            }
          }
          if (loopController.signal.aborted || shuttingDown) break;
          try {
            await delay(intervalMs, undefined, { signal: loopController.signal });
          } catch {
            break;
          }
        }
      })();
    }

    log(
      `host: listening (public=${addresses.public.address}:${addresses.public.port}, ` +
        `controls=${addresses.controls.address}:${addresses.controls.port}, ` +
        `webhook=${addresses.webhook.address}:${addresses.webhook.port}, ` +
        `diagnostics=${addresses.diagnostics.address}:${addresses.diagnostics.port})`,
    );

    function stop() {
      if (stopPromise) return stopPromise;
      stopPromise = (async () => {
        shuttingDown = true;
        loopController?.abort();
        shutdownController.abort();
        if (loopPromise) {
          await loopPromise;
        }
        // Drain pipeline + HTTP listeners and diagnostics server concurrently BEFORE closing SQLite/PG.
        // If runtime.stop() rejects, propagate without closing stores beneath active work.
        const [runtimeResult, diagResult] = await Promise.allSettled([
          runtime.stop(),
          diagnosticsServer ? diagnosticsServer.close() : Promise.resolve(),
        ]);
        if (runtimeResult.status === "rejected") {
          throw runtimeResult.reason;
        }
        if (diagResult.status === "rejected") {
          throw diagResult.reason;
        }
        tokenProvider.invalidateAll();
        controlsStore.close();
        if (pool) {
          await pool.end();
        }
        log("host: graceful drain complete; stores closed");
      })();
      return stopPromise;
    }

    return {
      runtime,
      monitor,
      publicErrorTracker,
      addresses,
      settings,
      controlsStore,
      tokenProvider,
      authority: Object.freeze({
        configurationAuthorityCurrent,
        policyComparisonAuthorityCurrent,
        configurationAuthorityEpoch,
      }),
      stop,
    };
  } catch (error) {
    await cleanupOnStartupFailure();
    throw error;
  }
}

/**
 * Boots the production host with persistent SIGTERM/SIGINT handlers registered BEFORE startup
 * (so signals during startup or repeated signals during drain never hard-kill mid-transaction)
 * and unregisters them after drain completes so Node's event loop exits cleanly without hanging.
 */
export async function runHostProcess({
  createHost = createProductionHost,
  signalTarget = process,
  log = (msg) => console.info(msg),
  logError = (msg) => console.error(msg),
  onExitCode = (code) => {
    process.exitCode = code;
  },
} = {}) {
  let host = null;
  let pendingSignal = null;
  let drainPromise = null;

  const detachSignals = () => {
    signalTarget.off("SIGTERM", onSigterm);
    signalTarget.off("SIGINT", onSigint);
  };

  const initiateDrain = (signal, activeHost) => {
    if (drainPromise) return drainPromise;
    log(`host: received ${signal}; draining active work`);
    drainPromise = activeHost
      .stop()
      .then(() => {
        onExitCode(0);
      })
      .catch(() => {
        logError("host: graceful drain failed; database handles left unforced");
        onExitCode(1);
      })
      .finally(() => {
        detachSignals();
      });
    return drainPromise;
  };

  const handleSignal = (signal) => {
    if (drainPromise) return;
    if (!host) {
      pendingSignal = pendingSignal ?? signal;
      log(`host: received ${signal} during startup; will drain immediately once initialized`);
      return;
    }
    void initiateDrain(signal, host);
  };

  const onSigterm = () => handleSignal("SIGTERM");
  const onSigint = () => handleSignal("SIGINT");

  signalTarget.on("SIGTERM", onSigterm);
  signalTarget.on("SIGINT", onSigint);

  try {
    host = await createHost();
  } catch (error) {
    detachSignals();
    throw error;
  }

  if (pendingSignal) {
    await initiateDrain(pendingSignal, host);
  }
  return host;
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  runHostProcess().catch((error) => {
    // Emit only safe error codes/messages; never dump raw secrets, tokens, or connection URIs.
    const safeCode =
      error && typeof error === "object" && typeof error.code === "string" ? error.code : "startup_failed";
    console.error(`host: failed closed (${safeCode})`);
    process.exit(1);
  });
}
