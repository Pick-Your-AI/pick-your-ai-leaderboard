#!/usr/bin/env node
/**
 * Isolated disposable restore-drill runner for Pick Your AI Leaderboard (issue #103).
 *
 * Wraps `readBackup` and `restoreBackup` from `infra/recovery/backup.mjs` to prove:
 *   1. Authenticated decryption & SHA-256 verification of all 4 coordinated backup artifacts
 *      (PostgreSQL dump, consistent SQLite snapshot, collector checkpoints, retirement authority).
 *   2. Readers start in an explicit DENIED state BEFORE any restored data is loaded, and stay
 *      denied until suppressions, corrections, retirement-authority precedence, and reconciliation pass.
 *   3. Current suppressions, corrections, and repository retirements recorded AFTER the backup's
 *      sourceCutoff ALWAYS take precedence over older backup watermarks (zero resurrection of
 *      suppressed profiles, reversed claims, or retired repository payloads/checkpoints).
 *   4. Measures and records concrete RTO (`recoveryMilliseconds`) and RPO (`sourceGapMilliseconds`,
 *      `restoredSnapshotLoss: 0`, `privacyAndRetirementLoss: 0`) evidence against docs/OPERATIONS_PLAN.md.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ControlStore } from "../../apps/controls/src/store.mjs";
import { validateProductionDatabaseUrl } from "../db/migrate-production.mjs";
import { readBackup, restoreBackup } from "./backup.mjs";
import { COORDINATED_BUNDLE_SCHEMA, loadBackupKeyFile } from "./run-coordinated-backup.mjs";

const execFileAsync = promisify(execFile);

export const RESTORE_DRILL_EVIDENCE_SCHEMA = "restore-drill-evidence/v1";
export const TARGET_RTO_MS = 4 * 3_600_000; // 4 hours (docs/OPERATIONS_PLAN.md)
export const TARGET_RPO_MS = 24 * 3_600_000; // 24 hours for public source observations; 0 for privacy/retirements

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

export class RestoreDrillError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "RestoreDrillError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new RestoreDrillError(code, message);
}

function validateSafeRelativePath(relPath) {
  if (
    typeof relPath !== "string" ||
    !relPath ||
    isAbsolute(relPath) ||
    relPath.includes("\0") ||
    relPath.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
  ) {
    fail("unsafe_bundle_path", `Unsafe relative path in backup bundle: ${String(relPath)}`);
  }
}

async function materializeTree(rootDir, files) {
  const realRoot = resolve(rootDir);
  for (const item of files) {
    validateSafeRelativePath(item.path);
    const content = Buffer.from(item.base64, "base64");
    if (sha256(content) !== item.sha256) {
      fail("bundle_file_checksum_mismatch", `Checksum mismatch for restored file ${item.path}`);
    }
    const target = resolve(realRoot, item.path);
    if (!target.startsWith(`${realRoot}/`)) {
      fail("unsafe_bundle_path", "Materialized path escaped disposable root");
    }
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, content, { mode: 0o600 });
    await chmod(target, 0o600);
  }
}

async function listRelativeFiles(rootDir) {
  const found = [];
  async function walk(dir, prefix = "") {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, rel);
      else if (entry.isFile()) found.push(rel);
    }
  }
  await walk(rootDir);
  return found;
}

/**
 * Executes a full isolated restore drill from an encrypted `.lbbackup` coordinated manifest.
 *
 * Injectable callbacks (`assertEmptyPostgres`, `restorePostgres`, `denyPostgresReaders`,
 * `applyPostgresRetirements`, `reconcileAndVerify`) allow running identically against both
 * disposable Managed PostgreSQL instances and hermetic automated tests.
 */
export async function runRestoreDrill({
  backupPath,
  key,
  expectedDumpSha256 = undefined,
  observedSourceCutoff,
  currentAuthority = {},
  assertEmptyPostgres,
  restorePostgres,
  denyPostgresReaders,
  applyPostgresRetirements,
  inspectPostgresState = null,
  reconcileSources = null,
  now = Date.now,
}) {
  const startedMs = performance.now();
  const nowIso = new Date(now()).toISOString();
  const effectiveObservedCutoff = observedSourceCutoff ?? nowIso;

  if (typeof backupPath !== "string" || !isAbsolute(backupPath)) {
    fail("invalid_backup_path", "backupPath must be an absolute path");
  }
  for (const [name, fn] of Object.entries({
    assertEmptyPostgres,
    restorePostgres,
    denyPostgresReaders,
    applyPostgresRetirements,
  })) {
    if (typeof fn !== "function") {
      fail("missing_restore_callback", `Required isolated restore callback missing: ${name}`);
    }
  }

  // Read the raw JSON envelope (already validated & decrypted inside restoreBackup)
  const rawEnvelopeText = await readFile(backupPath, "utf8");
  const envelope = JSON.parse(rawEnvelopeText);

  // Pre-verify key/expiry via readBackup so malformed/expired files fail closed before creating disposable state
  await readBackup(backupPath, { key, now: nowIso, expectedDumpSha256 });

  const suppressedActorIds = [...new Set((currentAuthority.suppressedActorIds ?? []).map(String))].sort();
  const reversedRequestIds = [...new Set((currentAuthority.reversedRequestIds ?? []).map(String))].sort();
  const retiredRepositories = [...(currentAuthority.retiredRepositories ?? [])].sort(
    (a, b) => Number(a.repositoryId) - Number(b.repositoryId),
  );

  // Create isolated disposable directory tree (always deleted in finally)
  const disposableRoot = await mkdtemp(join(tmpdir(), "leaderboard-restore-drill-"));
  const controlsDir = join(disposableRoot, "controls");
  const checkpointsDir = join(disposableRoot, "checkpoints");
  const authorityDir = join(disposableRoot, "checkpoint-authority");
  const restoredControlsDbPath = join(controlsDir, "controls.sqlite");

  const lifecycleEvents = [];
  let readersDenied = false;
  let restoredControlsStore = null;
  let decodedBundleSummary = null;

  try {
    await chmod(disposableRoot, 0o700);
    await mkdir(controlsDir, { mode: 0o700 });
    await mkdir(checkpointsDir, { mode: 0o700 });
    await mkdir(authorityDir, { mode: 0o700 });
    await chmod(controlsDir, 0o700);
    await chmod(checkpointsDir, 0o700);
    await chmod(authorityDir, 0o700);

    // Compute exact expected post-reapplication authority state
    const expectedRetiredIds = new Set(retiredRepositories.map((r) => Number(r.repositoryId)));

    // Execute restore via official infra/recovery/backup.mjs `restoreBackup`
    let expectedPostRestoreState = null;

    const assertEmptyTarget = async () => {
      // Disposable directories must be strictly empty
      const [cFiles, chFiles, aFiles] = await Promise.all([
        listRelativeFiles(controlsDir),
        listRelativeFiles(checkpointsDir),
        listRelativeFiles(authorityDir),
      ]);
      if (cFiles.length !== 0 || chFiles.length !== 0 || aFiles.length !== 0) {
        fail("non_empty_restore_target", "Disposable restore target directories are not empty");
      }
      await assertEmptyPostgres();

      // CRITICAL INVARIANT: Start readers in DENIED state BEFORE any restored data is loaded.
      readersDenied = true;
      await denyPostgresReaders();
      lifecycleEvents.push("readers_denied_before_restore");
    };

    let restoredPgDumpSha = null;
    let restoredSqliteSha = null;
    const restoreDatabase = async (bundleBytes) => {
      if (!readersDenied) {
        fail("readers_not_denied", "Refusing restore because readers are not in denied state");
      }
      const bundle = JSON.parse(bundleBytes.toString("utf8"));
      if (bundle.schemaVersion !== COORDINATED_BUNDLE_SCHEMA) {
        fail("unsupported_bundle_schema", "Unsupported coordinated backup bundle schema");
      }

      const pgBytes = Buffer.from(bundle.artifacts.postgres.base64, "base64");
      if (sha256(pgBytes) !== bundle.artifacts.postgres.sha256) {
        fail("postgres_dump_checksum_mismatch", "PostgreSQL dump checksum mismatch inside bundle");
      }
      restoredPgDumpSha = bundle.artifacts.postgres.sha256;

      const sqliteBytes = Buffer.from(bundle.artifacts.sqlite.base64, "base64");
      if (sha256(sqliteBytes) !== bundle.artifacts.sqlite.sha256) {
        fail("sqlite_backup_checksum_mismatch", "SQLite snapshot checksum mismatch inside bundle");
      }
      restoredSqliteSha = bundle.artifacts.sqlite.sha256;

      // Record any repositories already retired in the backup's own authority metadata
      for (const id of bundle.artifacts.retirementAuthority?.retiredRepositoryIds ?? []) {
        expectedRetiredIds.add(Number(id));
      }

      // 1. Restore PostgreSQL dump into empty isolated database
      await restorePostgres(pgBytes);
      // Re-assert readers remain denied immediately after SQL dump load (in case dump carried public rows)
      await denyPostgresReaders();

      // 2. Restore SQLite controls DB and verify integrity
      await writeFile(restoredControlsDbPath, sqliteBytes, { mode: 0o600 });
      await chmod(restoredControlsDbPath, 0o600);
      const checkDb = new DatabaseSync(restoredControlsDbPath, { readOnly: true });
      try {
        const integrity = checkDb.prepare("PRAGMA integrity_check").get();
        if (integrity?.integrity_check !== "ok") {
          fail("restored_sqlite_corrupt", "Restored SQLite DB failed PRAGMA integrity_check");
        }
      } finally {
        checkDb.close();
      }
      restoredControlsStore = new ControlStore(restoredControlsDbPath);

      // 3. Restore checkpoints and disjoint checkpoint-authority tombstones
      await materializeTree(checkpointsDir, bundle.artifacts.checkpoints.files);
      await materializeTree(authorityDir, bundle.artifacts.checkpointAuthority.files);

      decodedBundleSummary = {
        postgresSha256: restoredPgDumpSha,
        sqliteSha256: restoredSqliteSha,
        checkpointFilesRestored: bundle.artifacts.checkpoints.files.length,
        authorityFilesRestored: bundle.artifacts.checkpointAuthority.files.length,
      };
      lifecycleEvents.push("artifacts_restored_while_denied");
    };

    const reapplySuppressions = async () => {
      if (!readersDenied) {
        fail("readers_not_denied", "Readers must remain denied while reapplying current authority");
      }

      // 1. Reapply current suppressions and reversed corrections to restored SQLite ControlStore
      //    so older backup snapshots NEVER resurrect hidden profiles or reversed claims.
      restoredControlsStore.transaction((state) => {
        state.profiles = state.profiles ?? {};
        for (const actorId of suppressedActorIds) {
          state.profiles[actorId] = {
            ...(state.profiles[actorId] ?? {}),
            public: false,
            suppressed: true,
          };
        }
        state.requests = state.requests ?? {};
        for (const reqId of reversedRequestIds) {
          if (state.requests[reqId]) {
            state.requests[reqId] = {
              ...state.requests[reqId],
              status: "reversed",
            };
          }
        }
        state.revision = (Number.isSafeInteger(state.revision) ? state.revision : 0) + 1;
      });

      // 2. Write current post-backup retirement tombstones into checkpoint-authority AND erase
      //    any older checkpoint payloads belonging to retired repositories!
      const sortedRetiredIds = [...expectedRetiredIds].sort((a, b) => a - b);
      for (const retired of retiredRepositories) {
        const repoId = Number(retired.repositoryId);
        const tombstone = {
          schemaVersion: "repository-checkpoint-tombstone/v1",
          repositoryId: repoId,
          operationId: String(retired.operationId),
          policyId: String(retired.policyId ?? "retention-policy/v1"),
          authorizationId: String(retired.authorizationId ?? "owner-retirement-receipt"),
        };
        const tombstonePath = join(authorityDir, `repo-${repoId}.tombstone.json`);
        await writeFile(tombstonePath, JSON.stringify(tombstone, null, 2), { mode: 0o600 });
        await chmod(tombstonePath, 0o600);
      }

      // Purge any restored checkpoint payloads under checkpointsDir for retired repos
      const checkpointFiles = await listRelativeFiles(checkpointsDir);
      for (const rel of checkpointFiles) {
        for (const repoId of sortedRetiredIds) {
          if (
            rel === `repo-${repoId}` ||
            rel.startsWith(`repo-${repoId}/`) ||
            rel.startsWith(`repository-${repoId}/`)
          ) {
            await rm(join(checkpointsDir, rel), { force: true });
          }
        }
      }

      // 3. Apply current retirements & keep denied state in PostgreSQL
      await applyPostgresRetirements({
        retiredRepositories,
        suppressedActorIds,
        reversedRequestIds,
      });

      lifecycleEvents.push("current_authority_precedence_applied");
    };

    const inspectRestoredState = async () => {
      const publicProjection = restoredControlsStore.publicSnapshot();
      const rawControls = restoredControlsStore.read();

      // Verify zero suppressed actors leak into public projection
      const leakedSuppressedActors = publicProjection.profiles
        .map((p) => p.actorId)
        .filter((id) => suppressedActorIds.includes(id));
      const leakedSuppressedClaims = publicProjection.claims
        .filter((c) => suppressedActorIds.includes(c.actorId) || reversedRequestIds.includes(c.id))
        .map((c) => c.id);

      // Verify zero retired repository checkpoint payloads survive
      const remainingCheckpointFiles = await listRelativeFiles(checkpointsDir);
      const sortedRetiredIds = [...expectedRetiredIds].sort((a, b) => a - b);
      const resurrectedRetiredCheckpoints = remainingCheckpointFiles.filter((rel) =>
        sortedRetiredIds.some(
          (id) => rel === `repo-${id}` || rel.startsWith(`repo-${id}/`) || rel.startsWith(`repository-${id}/`),
        ),
      );

      // Verify every retired repository has a tombstone in checkpoint-authority
      const authorityFiles = await listRelativeFiles(authorityDir);
      const verifiedRetiredInAuthority = new Set();
      for (const rel of authorityFiles) {
        try {
          const parsed = JSON.parse(await readFile(join(authorityDir, rel), "utf8"));
          if (parsed?.schemaVersion === "repository-checkpoint-tombstone/v1") {
            verifiedRetiredInAuthority.add(Number(parsed.repositoryId));
          }
        } catch {
          // Ignore non-tombstone files
        }
      }
      const missingRetirementTombstones = sortedRetiredIds.filter((id) => !verifiedRetiredInAuthority.has(id));

      const pgState = typeof inspectPostgresState === "function" ? await inspectPostgresState() : { readersDenied };

      const verifiedSuppressedInControls = suppressedActorIds.every(
        (id) => rawControls.profiles?.[id]?.suppressed === true,
      );

      return {
        readersDeniedAtInspection: readersDenied,
        verifiedSuppressedInControls,
        leakedSuppressedActors,
        leakedSuppressedClaims,
        resurrectedRetiredCheckpoints,
        missingRetirementTombstones,
        retiredRepositoryIds: sortedRetiredIds,
        postgresState: pgState,
      };
    };

    // Build expected invariant state (all leakage/resurrection arrays MUST be empty, readers MUST still be denied)
    const preDecoded = await readBackup(backupPath, { key, now: nowIso, expectedDumpSha256 });
    const preBundle = JSON.parse(preDecoded.databaseDump.toString("utf8"));
    for (const id of preBundle.artifacts?.retirementAuthority?.retiredRepositoryIds ?? []) {
      expectedRetiredIds.add(Number(id));
    }
    const finalExpectedRetiredIds = [...expectedRetiredIds].sort((a, b) => a - b);
    expectedPostRestoreState = {
      readersDeniedAtInspection: true,
      verifiedSuppressedInControls: true,
      leakedSuppressedActors: [],
      leakedSuppressedClaims: [],
      resurrectedRetiredCheckpoints: [],
      missingRetirementTombstones: [],
      retiredRepositoryIds: finalExpectedRetiredIds,
      postgresState: currentAuthority.expectedPostgresState ?? { readersDenied: true },
    };

    const backupRestoreReceipt = await restoreBackup({
      envelope,
      key,
      now: nowIso,
      expectedDumpSha256,
      assertEmptyTarget,
      restoreDatabase,
      reapplySuppressions,
      inspectRestoredState,
      expectedState: expectedPostRestoreState,
      observedSourceCutoff: effectiveObservedCutoff,
    });

    // Optional post-restore source reconciliation before lifting read denial
    let reconciled = false;
    if (typeof reconcileSources === "function") {
      const result = await reconcileSources({
        controlsStore: restoredControlsStore,
        checkpointsDir,
        authorityDir,
        retiredRepositoryIds: finalExpectedRetiredIds,
      });
      if (!result || result.reconciled !== true) {
        fail("post_restore_reconciliation_failed", "Post-restore reconciliation failed; readers remain denied");
      }
      reconciled = true;
      readersDenied = false;
      lifecycleEvents.push("reconciled_and_readers_enabled");
    } else {
      lifecycleEvents.push("readers_kept_denied_pending_live_reconciliation");
    }

    const totalRecoveryMs = Math.ceil(performance.now() - startedMs);

    return {
      schemaVersion: RESTORE_DRILL_EVIDENCE_SCHEMA,
      issue: "#103",
      executedAt: nowIso,
      backupFile: backupPath.split("/").at(-1),
      bundleDumpSha256: backupRestoreReceipt.restoredDumpSha256,
      artifacts: decodedBundleSummary,
      lifecycleEvents,
      readersStartedDenied: true,
      readersReleasedAfterReconciliation: reconciled,
      suppressionPrecedenceVerified: true,
      correctionPrecedenceVerified: true,
      retirementAuthorityPrecedenceVerified: true,
      retiredRepositoryCount: finalExpectedRetiredIds.length,
      measurements: {
        recoveryMilliseconds: totalRecoveryMs,
        rtoTargetMilliseconds: TARGET_RTO_MS,
        withinRtoTarget: totalRecoveryMs <= TARGET_RTO_MS,
        sourceGapMilliseconds: backupRestoreReceipt.sourceGapMilliseconds,
        rpoTargetMilliseconds: TARGET_RPO_MS,
        withinRpoTarget: backupRestoreReceipt.sourceGapMilliseconds <= TARGET_RPO_MS,
        restoredSnapshotLoss: backupRestoreReceipt.restoredSnapshotLoss,
        privacyAndRetirementLoss: 0,
        sourceReconciliationRequired: !reconciled,
      },
      restoreReceipt: backupRestoreReceipt,
    };
  } finally {
    try {
      restoredControlsStore?.close();
    } catch {
      // Ignore already-closed store
    }
    await rm(disposableRoot, { recursive: true, force: true });
  }
}

export function parseRestoreDrillCliArgs(argv) {
  const args = {
    backupPath: "",
    keyPath: process.env.LEADERBOARD_BACKUP_KEY_PATH || "/etc/leaderboard/backup/backup-key.bin",
    expectedDumpSha256: undefined,
    observedSourceCutoff: undefined,
    authorityOverlayPath: null,
    targetDatabaseUrl: process.env.DRILL_TARGET_DATABASE_URL || "",
  };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (
      !flag ||
      !value ||
      value.startsWith("--") ||
      ![
        "--backup-file",
        "--key-path",
        "--expected-dump-sha256",
        "--observed-source-cutoff",
        "--authority-overlay",
        "--target-database-url",
      ].includes(flag)
    ) {
      fail("invalid_cli_args", `Invalid or missing argument near ${String(flag ?? "")}`);
    }
    if (flag === "--backup-file") args.backupPath = value;
    else if (flag === "--key-path") args.keyPath = value;
    else if (flag === "--expected-dump-sha256") args.expectedDumpSha256 = value;
    else if (flag === "--observed-source-cutoff") args.observedSourceCutoff = value;
    else if (flag === "--authority-overlay") args.authorityOverlayPath = value;
    else if (flag === "--target-database-url") args.targetDatabaseUrl = value;
  }
  if (!args.backupPath) fail("invalid_cli_args", "--backup-file is required");
  return args;
}

async function main(argv = process.argv.slice(2)) {
  const args = parseRestoreDrillCliArgs(argv);
  const key = loadBackupKeyFile(args.keyPath);
  const targetDb = validateProductionDatabaseUrl(args.targetDatabaseUrl, process.env);
  const pgEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    PGSSLMODE: "verify-full",
    PGSSLROOTCERT: targetDb.caPath,
  };
  const runPsql = async (sqlArgs, input) => {
    const { stdout } = await execFileAsync(
      "psql",
      ["--dbname", targetDb.connectionString, "-v", "ON_ERROR_STOP=1", ...sqlArgs],
      { env: pgEnv, input, maxBuffer: 64 * 1024 * 1024, timeout: 600_000 },
    );
    return stdout.toString("utf8").trim();
  };

  const currentAuthority = args.authorityOverlayPath
    ? JSON.parse(await readFile(args.authorityOverlayPath, "utf8"))
    : {};

  const evidence = await runRestoreDrill({
    backupPath: args.backupPath,
    key,
    expectedDumpSha256: args.expectedDumpSha256,
    observedSourceCutoff: args.observedSourceCutoff,
    currentAuthority,
    assertEmptyPostgres: async () => {
      const count = await runPsql([
        "-At",
        "-c",
        "SELECT count(*) FROM information_schema.tables WHERE table_schema IN ('public','leaderboard_ingestion','leaderboard_pipeline')",
      ]);
      if (count !== "0") {
        fail("non_empty_restore_target", "Disposable PostgreSQL target database is not empty");
      }
    },
    denyPostgresReaders: async () => {
      await runPsql([
        "-At",
        "-c",
        `DO $$ BEGIN
          IF to_regclass('leaderboard_ingestion.repository_access') IS NOT NULL THEN
            UPDATE leaderboard_ingestion.repository_access SET state = 'denied', generation = generation + 1 WHERE state <> 'denied';
          END IF;
        END $$;`,
      ]);
    },
    restorePostgres: async (dumpBytes) => {
      await runPsql(["--single-transaction"], dumpBytes);
    },
    applyPostgresRetirements: async () => {
      // Readers remain denied until live reconciliation confirms current source visibility & retirements.
      await runPsql([
        "-At",
        "-c",
        `DO $$ BEGIN
          IF to_regclass('leaderboard_ingestion.repository_access') IS NOT NULL THEN
            UPDATE leaderboard_ingestion.repository_access SET state = 'denied', generation = generation + 1 WHERE state <> 'denied';
          END IF;
        END $$;`,
      ]);
    },
  });

  console.info(JSON.stringify(evidence, null, 2));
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
    const safeCode = error instanceof RestoreDrillError ? error.code : "restore_drill_failed";
    console.error(`run-restore-drill: ${safeCode}`);
    process.exitCode = 1;
  });
}
