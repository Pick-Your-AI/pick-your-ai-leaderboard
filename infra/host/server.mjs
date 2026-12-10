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
import { loadHostRuntimeSettings } from "./host-config.mjs";

const SOURCE_RECEIPT_TTL_MS = 300_000;

/**
 * Builds the privileged sourceVerifier callback for controls configuration proposals.
 * Verifies every requested repository live via probeRepository (requiring public visibility
 * and approved immutable ID/installationId/slug/families) and checks metrics against
 * approvedPolicyVersions. Projects require explicit external receipts and fail closed here.
 */
export function createHostSourceVerifier({ hostConfig, probeRepository, now = Date.now }) {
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
      if (metric.enabled && !approved) {
        throw new ControlError(409, "Metric policy version is not approved");
      }
      return {
        id: metric.id,
        policyVersion: metric.policyVersion,
        policyLink: metric.policyLink,
        policyApproved: approved,
        sourceTested: metric.enabled ? approved : false,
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
  let tokenProvider = null;
  let shuttingDown = false;
  let loopController = null;
  let loopPromise = null;
  let closed = false;

  const cleanupOnStartupFailure = async () => {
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
        query_timeout: 10_000,
        statement_timeout: 8_000,
        lock_timeout: 8_000,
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

    const repoIdsByInstallation = new Map([
      [settings.hostConfig.installationId, settings.hostConfig.pipelineConfig.repositories.map((repo) => repo.id)],
    ]);
    tokenProvider = components.github.createGithubAppTokenProvider({
      appId: settings.secrets.githubAppId,
      privateKey: settings.secrets.githubAppPrivateKey,
      installationIds: [settings.hostConfig.installationId],
      repositoryIdsByInstallation: repoIdsByInstallation,
      fetch: githubFetch,
      now,
    });
    const authAwareFetch = tokenProvider.createAuthAwareFetch(githubFetch);

    const githubClient = new components.github.GithubReadClient({
      apiOrigin: "https://api.github.com",
      token: tokenProvider.token,
      checkpoints,
      fetch: authAwareFetch,
      now,
    });

    const assertAuthorized = () => {
      if (shuttingDown) throw new Error("host_shutting_down");
    };

    const collectionSource = createGithubCollectionSource({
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
      probeRepository: collectionSource.probeRepository,
      now,
    });

    const knownMetricIds = components.metrics.metricRegistryV1.metrics.map((metric) => metric.id);

    const controlsAuthentication = {
      provider: oauthProvider,
      origin: settings.hostConfig.controlsOrigin,
      loginSuccessPath: settings.hostConfig.loginSuccessPath,
      rolesForActor: (actorId) => ({
        roles: [...(settings.hostConfig.roles.actors.get(String(actorId)) ?? [])],
        version: settings.hostConfig.roles.version,
      }),
      approvedPolicyVersions: [...settings.hostConfig.approvedPolicyVersions],
      knownMetricIds,
      sourceVerifier,
      now,
    };

    const expectedConfigDigest = settings.hostConfig.configDigest;
    const expectedApprovalReceipt = settings.hostConfig.pipelineConfig.approvalReceipt;

    // Keep createPipeline's built-in defaultSource (constructed internally via createGithubCollectionSource)
    // active so comments/content-edit inventories, onUnavailable, and useRestSnapshotRevisions stay wired.
    runtime = await createPipeline({
      components,
      db,
      controlsStore,
      dataMode: "public",
      config: settings.hostConfig.pipelineConfig,
      githubClient,
      sourceId: settings.hostConfig.sourceId,
      probeRepository: collectionSource.probeRepository,
      cursorSecret: settings.secrets.cursorSecret,
      webhookSecrets: [...settings.secrets.webhookSecrets],
      controlsAuthentication,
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

    const addresses = await runtime.start({
      public: { ...settings.listeners.public },
      controls: { ...settings.listeners.controls },
      webhook: { ...settings.listeners.webhook },
    });

    if (startCollector) {
      loopController = new AbortController();
      const { intervalMs, maxPages } = settings.hostConfig.collection;
      loopPromise = (async () => {
        while (!loopController.signal.aborted && !shuttingDown) {
          try {
            await runtime.runOnce({ maxPages });
          } catch {
            // Durable receipts preserve retry state; health reads fail closed without tearing down HTTP listeners.
            logError("host: collection cycle completed with error; awaiting next interval");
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
        `webhook=${addresses.webhook.address}:${addresses.webhook.port})`,
    );

    async function stop() {
      if (closed) return;
      shuttingDown = true;
      loopController?.abort();
      if (loopPromise) {
        await loopPromise;
      }
      // Await full pipeline + HTTP drain BEFORE touching SQLite or PostgreSQL pools.
      // If runtime.stop() rejects, propagate without closing stores beneath active work.
      await runtime.stop();
      closed = true;
      tokenProvider.invalidateAll();
      controlsStore.close();
      if (pool) {
        await pool.end();
      }
      log("host: graceful drain complete; stores closed");
    }

    return {
      runtime,
      addresses,
      settings,
      controlsStore,
      tokenProvider,
      stop,
    };
  } catch (error) {
    await cleanupOnStartupFailure();
    throw error;
  }
}

async function main() {
  const host = await createProductionHost();
  let stopping = null;

  const handleSignal = (signal) => {
    if (stopping) return;
    console.info(`host: received ${signal}; draining active work`);
    stopping = host
      .stop()
      .then(() => {
        process.exitCode = 0;
      })
      .catch(() => {
        console.error("host: graceful drain failed; database handles left unforced");
        process.exitCode = 1;
      });
  };

  process.once("SIGTERM", () => handleSignal("SIGTERM"));
  process.once("SIGINT", () => handleSignal("SIGINT"));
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
  main().catch((error) => {
    // Emit only safe error codes/messages; never dump raw secrets, tokens, or connection URIs.
    const safeCode =
      error && typeof error === "object" && typeof error.code === "string" ? error.code : "startup_failed";
    console.error(`host: failed closed (${safeCode})`);
    process.exit(1);
  });
}
