#!/usr/bin/env node
/**
 * Isolated disposable restore-drill runner for Pick Your AI Leaderboard (issue #103).
 *
 * Wraps `restoreBackup` from `infra/recovery/backup.mjs` and real `FileCheckpointStore` /
 * `ControlStore` primitives to prove:
 *   1. Authenticated decryption & SHA-256 verification of all 4 coordinated backup artifacts
 *      (PostgreSQL dump, consistent SQLite snapshot, collector checkpoints, retirement authority).
 *   2. Readers start in an explicit DENIED (`repository_access.state = 'unavailable'`) state
 *      BEFORE any restored data is loaded, and stay denied until suppressions, corrections,
 *      retirement-authority precedence, and reconciliation pass.
 *   3. Current suppressions, corrections, and repository retirements recorded AFTER the backup's
 *      sourceCutoff ALWAYS take precedence over older backup watermarks:
 *        - `ControlStore.transaction(..., { publish: true })` regenerates `controls_publication`
 *          so suppressed profiles and withdrawn claims NEVER leak through `publicSnapshot()`.
 *        - `FileCheckpointStore.forRepository(repoId).retire(...)` writes canonical single-line
 *          `<repositoryId>.json` tombstones and purges `repositories-v1/<repositoryId>/` payloads.
 *        - PostgreSQL marks `repository_access.state = 'unavailable'` and records/verifies
 *          `repository_retirements` rows via safe `spawn("psql")` stdin piping (zero passwords in argv).
 *   4. Measures and records concrete RTO (`recoveryMilliseconds`) and RPO (`sourceGapMilliseconds`,
 *      `restoredSnapshotLoss: 0`, `privacyAndRetirementLoss: 0`) evidence against docs/OPERATIONS_PLAN.md.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { ControlStore } from "../../apps/controls/src/store.mjs";
import { FileCheckpointStore } from "../../packages/github/dist/index.js";
import { validateProductionDatabaseUrl } from "../db/migrate-production.mjs";
import { restoreBackup } from "./backup.mjs";
import { COORDINATED_BUNDLE_SCHEMA, buildPgEnvFromValidatedUrl, loadBackupKeyFile } from "./run-coordinated-backup.mjs";

export const RESTORE_DRILL_EVIDENCE_SCHEMA = "restore-drill-evidence/v1";
export const TARGET_RTO_MS = 4 * 3_600_000; // 4 hours (docs/OPERATIONS_PLAN.md)
export const TARGET_RPO_MS = 24 * 3_600_000; // 24 hours for public source observations; 0 for privacy/retirements

const MAX_ENVELOPE_FILE_BYTES = 192 * 1024 * 1024;
const MAX_OVERLAY_FILE_BYTES = 2 * 1024 * 1024;
const MAX_DECOMPRESSED_BUNDLE_BYTES = 160 * 1024 * 1024;
const TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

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

function readBoundedJsonFileNoFollow(filePath, maxBytes, label) {
  if (typeof filePath !== "string" || !isAbsolute(filePath)) {
    fail("invalid_path", `${label} must be an absolute path`);
  }
  let fd;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ELOOP") {
      fail("invalid_file", `${label} must not be a symbolic link`);
    }
    fail("missing_file", `${label} is missing or unreadable`);
  }
  let text;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) {
      fail("invalid_file_size", `${label} exceeds safe byte bounds`);
    }
    text = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  try {
    return JSON.parse(text);
  } catch {
    fail("invalid_json", `${label} is not valid JSON`);
  }
}

export function validateCurrentAuthorityOverlay(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail("invalid_authority_overlay", "currentAuthority overlay must be a JSON object");
  }
  const suppressedActorIds = [...new Set((raw.suppressedActorIds ?? []).map(String))].sort();
  for (const id of suppressedActorIds) {
    if (!/^[1-9][0-9]{0,19}$/.test(id)) {
      fail("invalid_authority_overlay", `Invalid suppressedActorId: ${id}`);
    }
  }
  const reversedRequestIds = [...new Set((raw.reversedRequestIds ?? []).map(String))].sort();
  for (const id of reversedRequestIds) {
    if (!TOKEN_RE.test(id)) {
      fail("invalid_authority_overlay", `Invalid reversedRequestId: ${id}`);
    }
  }
  const seenRetired = new Set();
  const retiredRepositories = [];
  for (const entry of raw.retiredRepositories ?? []) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      fail("invalid_authority_overlay", "Each retiredRepositories entry must be an object");
    }
    const repositoryId = Number(entry.repositoryId);
    if (!Number.isSafeInteger(repositoryId) || repositoryId < 1 || seenRetired.has(repositoryId)) {
      fail("invalid_authority_overlay", "Invalid or duplicate retired repositoryId");
    }
    seenRetired.add(repositoryId);
    const operationId = String(entry.operationId ?? "");
    const policyId = String(entry.policyId ?? "retention-policy-v1");
    const authorizationId = String(entry.authorizationId ?? "owner-retirement-receipt");
    const operatorId = String(entry.operatorId ?? "restore-drill-operator");
    for (const tok of [operationId, policyId, authorizationId, operatorId]) {
      if (!TOKEN_RE.test(tok)) {
        fail("invalid_authority_overlay", "Invalid retirement binding identifier");
      }
    }
    let expectedGeneration = null;
    if (entry.expectedGeneration !== undefined && entry.expectedGeneration !== null) {
      expectedGeneration = Number(entry.expectedGeneration);
      if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 1) {
        fail("invalid_authority_overlay", "Invalid retired repository expectedGeneration");
      }
    }
    let sourceGeneration = null;
    if (entry.sourceGeneration !== undefined && entry.sourceGeneration !== null) {
      sourceGeneration = Number(entry.sourceGeneration);
      if (
        !Number.isSafeInteger(sourceGeneration) ||
        sourceGeneration < 2 ||
        (expectedGeneration !== null && sourceGeneration <= expectedGeneration)
      ) {
        fail("invalid_authority_overlay", "Invalid retired repository sourceGeneration");
      }
    }
    retiredRepositories.push({
      repositoryId,
      operationId,
      policyId,
      authorizationId,
      operatorId,
      ...(expectedGeneration !== null ? { expectedGeneration } : {}),
      ...(sourceGeneration !== null ? { sourceGeneration } : {}),
    });
  }
  retiredRepositories.sort((a, b) => a.repositoryId - b.repositoryId);
  return {
    suppressedActorIds,
    reversedRequestIds,
    retiredRepositories,
    expectedPostgresState: raw.expectedPostgresState,
  };
}

function validateSafeRelativePath(relPath) {
  if (
    typeof relPath !== "string" ||
    !relPath ||
    isAbsolute(relPath) ||
    relPath.includes("\0") ||
    relPath.includes("\\") ||
    relPath.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
  ) {
    fail("unsafe_bundle_path", `Unsafe relative path in backup bundle: ${String(relPath)}`);
  }
}

async function materializeTree(rootDir, files) {
  const realRoot = resolve(rootDir);
  const seen = new Set();
  for (const item of files) {
    validateSafeRelativePath(item.path);
    if (seen.has(item.path)) {
      fail("duplicate_bundle_path", `Duplicate path in backup bundle: ${item.path}`);
    }
    seen.add(item.path);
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

function decodeCoordinatedBundle(bundleBytes) {
  let jsonBuffer = bundleBytes;
  if (bundleBytes.length >= 2 && bundleBytes[0] === 0x1f && bundleBytes[1] === 0x8b) {
    jsonBuffer = gunzipSync(bundleBytes, { maxOutputLength: MAX_DECOMPRESSED_BUNDLE_BYTES });
  }
  const bundle = JSON.parse(jsonBuffer.toString("utf8"));
  if (!bundle || bundle.schemaVersion !== COORDINATED_BUNDLE_SCHEMA) {
    fail("unsupported_bundle_schema", "Unsupported coordinated backup bundle schema");
  }
  return bundle;
}

/**
 * Spawns `psql` with credentials strictly in environment variables (never argv),
 * piping optional SQL `input` cleanly into `stdin` with bounded stdout/stderr and timeout.
 */
export function spawnPsql({ pgEnv, args = [], input = null, psqlBin = "psql", timeoutMs = 600_000 }) {
  return new Promise((resolvePsql, rejectPsql) => {
    const child = spawn(psqlBin, ["-v", "ON_ERROR_STOP=1", ...args], {
      env: pgEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdoutChunks = [];
    let stdoutBytes = 0;
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      rejectPsql(new RestoreDrillError("psql_timeout", "psql command timed out"));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes <= 4 * 1024 * 1024) stdoutChunks.push(chunk);
    });
    child.stderr.resume();
    child.once("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPsql(new RestoreDrillError("psql_spawn_failed", "Failed to spawn psql"));
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        rejectPsql(new RestoreDrillError("psql_failed", `psql exited with status ${String(code)}`));
        return;
      }
      resolvePsql(Buffer.concat(stdoutChunks).toString("utf8").trim());
    });

    if (input !== null && input !== undefined) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    } else {
      child.stdin.end();
    }
  });
}

/**
 * Executes a full isolated restore drill from an encrypted `.lbbackup` coordinated manifest.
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

  const authority = validateCurrentAuthorityOverlay(currentAuthority);
  const { suppressedActorIds, reversedRequestIds, retiredRepositories } = authority;

  // Bounded O_NOFOLLOW single read of the encrypted envelope
  const envelope = readBoundedJsonFileNoFollow(backupPath, MAX_ENVELOPE_FILE_BYTES, "backup envelope");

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
  const allRetiredIds = new Set(retiredRepositories.map((r) => r.repositoryId));

  try {
    await chmod(disposableRoot, 0o700);
    await mkdir(controlsDir, { mode: 0o700 });
    await mkdir(checkpointsDir, { mode: 0o700 });
    await mkdir(authorityDir, { mode: 0o700 });
    await chmod(controlsDir, 0o700);
    await chmod(checkpointsDir, 0o700);
    await chmod(authorityDir, 0o700);

    const assertEmptyTarget = async () => {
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

    const restoreDatabase = async (bundleBytes) => {
      if (!readersDenied) {
        fail("readers_not_denied", "Refusing restore because readers are not in denied state");
      }
      const bundle = decodeCoordinatedBundle(bundleBytes);

      const pgBytes = Buffer.from(bundle.artifacts.postgres.base64, "base64");
      if (sha256(pgBytes) !== bundle.artifacts.postgres.sha256) {
        fail("postgres_dump_checksum_mismatch", "PostgreSQL dump checksum mismatch inside bundle");
      }

      const sqliteBytes = Buffer.from(bundle.artifacts.sqlite.base64, "base64");
      if (sha256(sqliteBytes) !== bundle.artifacts.sqlite.sha256) {
        fail("sqlite_backup_checksum_mismatch", "SQLite snapshot checksum mismatch inside bundle");
      }

      for (const id of bundle.artifacts.retirementAuthority?.retiredRepositoryIds ?? []) {
        const parsedId = Number(id);
        if (Number.isSafeInteger(parsedId) && parsedId >= 1) {
          allRetiredIds.add(parsedId);
        }
      }

      // 1. Restore PostgreSQL dump into empty isolated database and immediately re-assert reader denial
      await restorePostgres(pgBytes);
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
        postgresSha256: bundle.artifacts.postgres.sha256,
        sqliteSha256: bundle.artifacts.sqlite.sha256,
        checkpointFilesRestored: bundle.artifacts.checkpoints.files.length,
        authorityFilesRestored: bundle.artifacts.checkpointAuthority.files.length,
      };
      lifecycleEvents.push("artifacts_restored_while_denied");
    };

    const reapplySuppressions = async () => {
      if (!readersDenied) {
        fail("readers_not_denied", "Readers must remain denied while reapplying current authority");
      }

      // 1. Reapply current suppressions and withdrawn corrections WITH `{ publish: true }` so
      //    `controls_publication.profiles` and `controls_publication.claims` are atomically regenerated!
      restoredControlsStore.transaction(
        (state) => {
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
                status: "withdrawn",
              };
            }
          }
        },
        { publish: true },
      );

      // 2. Use the real FileCheckpointStore.forRepository(id).retire(...) so canonical single-line
      //    `<repositoryId>.json` tombstones are written and `repositories-v1/<repositoryId>/` payloads are purged!
      const checkpointStore = new FileCheckpointStore(checkpointsDir, {
        tombstoneDirectory: authorityDir,
      });
      for (const retired of retiredRepositories) {
        await checkpointStore.forRepository(retired.repositoryId).retire({
          operationId: retired.operationId,
          policyId: retired.policyId,
          authorizationId: retired.authorizationId,
        });
      }
      // Also purge any older checkpoint namespace directories for pre-backup retired repos
      for (const repoId of allRetiredIds) {
        await rm(join(checkpointsDir, "repositories-v1", String(repoId)), { recursive: true, force: true });
      }

      // 3. Apply current retirements & maintain unavailable/denied state in PostgreSQL
      await applyPostgresRetirements({
        retiredRepositories,
        allRetiredRepositoryIds: [...allRetiredIds].sort((a, b) => a - b),
        suppressedActorIds,
        reversedRequestIds,
      });

      lifecycleEvents.push("current_authority_precedence_applied");
    };

    let observedInspection = null;

    const inspectRestoredState = async () => {
      const publicProjection = restoredControlsStore.publicSnapshot();
      const rawControls = restoredControlsStore.read();

      // Verify zero suppressed actors or withdrawn claims leak into `controls_publication` / `publicSnapshot()`
      const leakedSuppressedActors = publicProjection.profiles
        .map((p) => p.actorId)
        .filter((id) => suppressedActorIds.includes(id));
      const leakedSuppressedClaims = publicProjection.claims
        .filter((c) => suppressedActorIds.includes(c.actorId) || reversedRequestIds.includes(c.id))
        .map((c) => c.id);

      // Verify using real FileCheckpointStore: every retired repo has NO payload dir AND assertActive() fails closed!
      const checkpointStore = new FileCheckpointStore(checkpointsDir, {
        tombstoneDirectory: authorityDir,
      });
      const remainingCheckpointFiles = await listRelativeFiles(checkpointsDir);
      const sortedRetiredIds = [...allRetiredIds].sort((a, b) => a - b);
      const resurrectedRetiredCheckpoints = remainingCheckpointFiles.filter((rel) =>
        sortedRetiredIds.some((id) => rel === `repositories-v1/${id}` || rel.startsWith(`repositories-v1/${id}/`)),
      );

      const activeRetiredRepositories = [];
      for (const repoId of sortedRetiredIds) {
        let rejectedAsRetired = false;
        try {
          await checkpointStore.forRepository(repoId).assertActive();
        } catch (error) {
          rejectedAsRetired = error instanceof Error && error.message === "repository_checkpoint_retired";
        }
        if (!rejectedAsRetired) {
          activeRetiredRepositories.push(repoId);
        }
      }

      const pgState = typeof inspectPostgresState === "function" ? await inspectPostgresState() : { readersDenied };
      const pgRetiredIds = Array.isArray(pgState?.retiredRepoIds)
        ? pgState.retiredRepoIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)
        : null;
      const missingPostgresRetirements =
        pgRetiredIds === null ? null : sortedRetiredIds.filter((id) => !pgRetiredIds.includes(id));

      const verifiedSuppressedInControls = suppressedActorIds.every(
        (id) => rawControls.profiles?.[id]?.suppressed === true,
      );
      const verifiedReversedInControls = reversedRequestIds.every(
        (id) => !rawControls.requests?.[id] || rawControls.requests[id].status === "withdrawn",
      );

      observedInspection = {
        verifiedSuppressedInControls,
        verifiedReversedInControls,
        leakedSuppressedActors,
        leakedSuppressedClaims,
        resurrectedRetiredCheckpoints,
        activeRetiredRepositories,
        missingPostgresRetirements,
        postgresState: pgState,
      };

      const inspected = {
        readersDeniedAtInspection: readersDenied,
        verifiedSuppressedInControls,
        verifiedReversedInControls,
        leakedSuppressedActors,
        leakedSuppressedClaims,
        resurrectedRetiredCheckpoints,
        activeRetiredRepositories,
        missingPostgresRetirements: missingPostgresRetirements ?? [],
      };
      if (authority.expectedPostgresState !== undefined) {
        inspected.postgresState = pgState;
      } else if (typeof pgState?.publicRepositoriesCount === "number") {
        inspected.publicRepositoriesCount = pgState.publicRepositoriesCount;
      }
      return inspected;
    };

    const expectedPostRestoreState = {
      readersDeniedAtInspection: true,
      verifiedSuppressedInControls: true,
      verifiedReversedInControls: true,
      leakedSuppressedActors: [],
      leakedSuppressedClaims: [],
      resurrectedRetiredCheckpoints: [],
      activeRetiredRepositories: [],
      missingPostgresRetirements: [],
      ...(authority.expectedPostgresState !== undefined
        ? { postgresState: authority.expectedPostgresState }
        : { publicRepositoriesCount: 0 }),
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

    const finalRetiredIds = [...allRetiredIds].sort((a, b) => a - b);

    // Optional post-restore source reconciliation before lifting read denial
    let reconciled = false;
    if (typeof reconcileSources === "function") {
      const result = await reconcileSources({
        controlsStore: restoredControlsStore,
        checkpointsDir,
        authorityDir,
        retiredRepositoryIds: finalRetiredIds,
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

    // Derive precedence verification and loss strictly from actual inspected evidence (null when unmeasured/empty).
    const suppressionPrecedenceVerified =
      suppressedActorIds.length > 0
        ? Boolean(
            observedInspection &&
            observedInspection.verifiedSuppressedInControls &&
            observedInspection.leakedSuppressedActors.length === 0 &&
            observedInspection.leakedSuppressedClaims.length === 0,
          )
        : null;
    const correctionPrecedenceVerified =
      reversedRequestIds.length > 0
        ? Boolean(
            observedInspection &&
            observedInspection.verifiedReversedInControls &&
            observedInspection.leakedSuppressedClaims.length === 0,
          )
        : null;
    const retirementAuthorityPrecedenceVerified =
      finalRetiredIds.length > 0
        ? observedInspection && observedInspection.missingPostgresRetirements !== null
          ? observedInspection.resurrectedRetiredCheckpoints.length === 0 &&
            observedInspection.activeRetiredRepositories.length === 0 &&
            observedInspection.missingPostgresRetirements.length === 0
          : null
        : null;
    const hasAuthorityCheck =
      suppressedActorIds.length > 0 || reversedRequestIds.length > 0 || finalRetiredIds.length > 0;
    const pgRetirementUnmeasured =
      finalRetiredIds.length > 0 && (!observedInspection || observedInspection.missingPostgresRetirements === null);
    const privacyAndRetirementLoss =
      !hasAuthorityCheck || !observedInspection || pgRetirementUnmeasured
        ? null
        : observedInspection.leakedSuppressedActors.length +
          observedInspection.leakedSuppressedClaims.length +
          observedInspection.resurrectedRetiredCheckpoints.length +
          observedInspection.activeRetiredRepositories.length +
          (observedInspection.missingPostgresRetirements?.length ?? 0);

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
      suppressionPrecedenceVerified,
      correctionPrecedenceVerified,
      retirementAuthorityPrecedenceVerified,
      retiredRepositoryCount: finalRetiredIds.length,
      retiredRepositoryIds: finalRetiredIds,
      measurements: {
        restorePhaseMilliseconds: totalRecoveryMs,
        recoveryMilliseconds: reconciled ? totalRecoveryMs : null,
        rtoTargetMilliseconds: TARGET_RTO_MS,
        withinRtoTarget: reconciled ? totalRecoveryMs <= TARGET_RTO_MS : null,
        sourceGapMilliseconds: backupRestoreReceipt.sourceGapMilliseconds,
        rpoTargetMilliseconds: TARGET_RPO_MS,
        withinRpoTarget: backupRestoreReceipt.sourceGapMilliseconds <= TARGET_RPO_MS,
        restoredSnapshotLoss: backupRestoreReceipt.restoredSnapshotLoss,
        privacyAndRetirementLoss,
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

/**
 * Builds valid PostgreSQL SQL (`state = 'unavailable'` per 003_collection.up.sql CHECK constraint)
 * to fence public readers and record post-backup repository retirements cleanly.
 * Matches `RepositoryRetirementStore.retire` (`packages/ingestion/src/retirement.ts`) semantics:
 * locks `repository_access` with `FOR UPDATE`, rejects conflicting retirement operations or
 * regressed generations, and updates `checked_at = clock_timestamp()`.
 */
export function buildPostgresDenyReadersSql() {
  return `DO $$ BEGIN
    IF to_regclass('leaderboard_ingestion.repository_access') IS NOT NULL THEN
      UPDATE leaderboard_ingestion.repository_access
         SET state = 'unavailable', generation = generation + 1, checked_at = clock_timestamp()
       WHERE state <> 'unavailable';
    END IF;
  END $$;`;
}

export function buildPostgresApplyRetirementSql(retired) {
  const repoId = Number(retired.repositoryId);
  if (!Number.isSafeInteger(repoId) || repoId < 1) {
    fail("invalid_authority_overlay", "Invalid retired repositoryId");
  }
  const expectedGen =
    retired.expectedGeneration !== undefined && retired.expectedGeneration !== null
      ? Number(retired.expectedGeneration)
      : null;
  const sourceGen =
    retired.sourceGeneration !== undefined && retired.sourceGeneration !== null
      ? Number(retired.sourceGeneration)
      : null;
  if (expectedGen !== null && (!Number.isSafeInteger(expectedGen) || expectedGen < 1)) {
    fail("invalid_authority_overlay", "Invalid expectedGeneration");
  }
  if (sourceGen !== null && (!Number.isSafeInteger(sourceGen) || sourceGen <= (expectedGen ?? 0))) {
    fail("invalid_authority_overlay", "Invalid sourceGeneration");
  }
  const lit = (v) => `'${String(v).replace(/'/g, "''")}'`;
  return `DO $$
  DECLARE
    cur_gen bigint;
    exp_gen bigint;
    new_gen bigint;
    prior_row leaderboard_ingestion.repository_retirements%ROWTYPE;
    prior_count integer;
  BEGIN
    IF to_regclass('leaderboard_ingestion.repository_access') IS NOT NULL THEN
      SELECT generation INTO cur_gen
        FROM leaderboard_ingestion.repository_access
       WHERE repository_id = ${repoId}
         FOR UPDATE;
      IF FOUND THEN
        IF to_regclass('leaderboard_ingestion.repository_retirements') IS NOT NULL THEN
          SELECT count(*) INTO prior_count
            FROM leaderboard_ingestion.repository_retirements
           WHERE repository_id = ${repoId} OR operation_id = ${lit(retired.operationId)};
          IF prior_count > 1 THEN
            RAISE EXCEPTION 'retirement_operation_conflict';
          ELSIF prior_count = 1 THEN
            SELECT * INTO prior_row
              FROM leaderboard_ingestion.repository_retirements
             WHERE repository_id = ${repoId} OR operation_id = ${lit(retired.operationId)};
            IF prior_row.operation_id <> ${lit(retired.operationId)}
               OR prior_row.repository_id <> ${repoId}
               OR prior_row.policy_version <> ${lit(retired.policyId)}
               OR prior_row.authorization_receipt <> ${lit(retired.authorizationId)}
               OR prior_row.operator_id <> ${lit(retired.operatorId)} THEN
              RAISE EXCEPTION 'retirement_operation_conflict';
            END IF;
            UPDATE leaderboard_ingestion.repository_access
               SET state = 'unavailable', checked_at = clock_timestamp()
             WHERE repository_id = ${repoId} AND state <> 'unavailable';
            RETURN;
          END IF;
        END IF;

        ${
          expectedGen !== null
            ? `IF cur_gen > ${expectedGen} THEN
          RAISE EXCEPTION 'retirement_generation_changed';
        END IF;
        exp_gen := ${expectedGen};
        new_gen := GREATEST(cur_gen + 1, ${sourceGen !== null ? sourceGen : expectedGen + 1});`
            : `exp_gen := cur_gen;
        new_gen := cur_gen + 1;`
        }

        UPDATE leaderboard_ingestion.repository_access
           SET state = 'unavailable', generation = new_gen, checked_at = clock_timestamp()
         WHERE repository_id = ${repoId};

        IF to_regclass('leaderboard_ingestion.repository_retirements') IS NOT NULL THEN
          INSERT INTO leaderboard_ingestion.repository_retirements
            (operation_id, repository_id, expected_generation, source_generation, policy_version, authorization_receipt, operator_id)
          VALUES (${lit(retired.operationId)}, ${repoId}, exp_gen, new_gen, ${lit(retired.policyId)}, ${lit(retired.authorizationId)}, ${lit(retired.operatorId)});
        END IF;
      END IF;
    END IF;
  END $$;`;
}

async function main(argv = process.argv.slice(2)) {
  const args = parseRestoreDrillCliArgs(argv);
  const key = loadBackupKeyFile(args.keyPath);
  const targetDb = validateProductionDatabaseUrl(args.targetDatabaseUrl, process.env);
  const pgEnv = buildPgEnvFromValidatedUrl(targetDb, process.env);

  const currentAuthority = args.authorityOverlayPath
    ? readBoundedJsonFileNoFollow(args.authorityOverlayPath, MAX_OVERLAY_FILE_BYTES, "authority overlay")
    : {};

  const evidence = await runRestoreDrill({
    backupPath: args.backupPath,
    key,
    expectedDumpSha256: args.expectedDumpSha256,
    observedSourceCutoff: args.observedSourceCutoff,
    currentAuthority,
    assertEmptyPostgres: async () => {
      const count = await spawnPsql({
        pgEnv,
        args: [
          "-At",
          "-c",
          "SELECT count(*) FROM information_schema.tables WHERE table_schema IN ('public','leaderboard_ingestion','leaderboard_pipeline')",
        ],
      });
      if (count !== "0") {
        fail("non_empty_restore_target", "Disposable PostgreSQL target database is not empty");
      }
    },
    denyPostgresReaders: async () => {
      await spawnPsql({ pgEnv, args: ["-At", "-c", buildPostgresDenyReadersSql()] });
    },
    restorePostgres: async (dumpBytes) => {
      await spawnPsql({ pgEnv, args: ["--single-transaction"], input: dumpBytes });
    },
    applyPostgresRetirements: async ({ retiredRepositories }) => {
      await spawnPsql({ pgEnv, args: ["-At", "-c", buildPostgresDenyReadersSql()] });
      for (const retired of retiredRepositories) {
        await spawnPsql({ pgEnv, args: ["-At", "-c", buildPostgresApplyRetirementSql(retired)] });
      }
    },
    inspectPostgresState: async () => {
      const publicCount = await spawnPsql({
        pgEnv,
        args: [
          "-At",
          "-c",
          `SELECT CASE WHEN to_regclass('leaderboard_ingestion.repository_access') IS NULL THEN 0
                       ELSE (SELECT count(*)::integer FROM leaderboard_ingestion.repository_access WHERE state = 'public')
                  END`,
        ],
      });
      const retiredJson = await spawnPsql({
        pgEnv,
        args: [
          "-At",
          "-c",
          `SELECT CASE WHEN to_regclass('leaderboard_ingestion.repository_retirements') IS NULL THEN '[]'
                       ELSE (SELECT COALESCE(json_agg(repository_id ORDER BY repository_id), '[]'::json)::text
                               FROM leaderboard_ingestion.repository_retirements)
                  END`,
        ],
      });
      return {
        publicRepositoriesCount: Number(publicCount),
        retiredRepoIds: JSON.parse(retiredJson || "[]").map(Number),
      };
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
