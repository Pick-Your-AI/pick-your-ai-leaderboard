#!/usr/bin/env node
/**
 * Coordinated application-consistent encrypted backup runner (docs/OPERATIONS_PLAN.md, issue #103).
 *
 * Captures all four backend state planes into a single authenticated AES-256-GCM manifest
 * wrapped via `infra/recovery/backup.mjs`:
 *   1. SQLite Controls DB via SQLite's online backup API (`node:sqlite` `backup()` — NEVER raw `cp`)
 *   2. Managed PostgreSQL 17 plain dump (`pg_dump` over `sslmode=verify-full`, or injected dumper)
 *   3. Private collector checkpoints (`/var/lib/leaderboard/checkpoints/`)
 *   4. Current retirement-authority metadata (`/var/lib/leaderboard/checkpoint-authority/` +
 *      retired repository records + controls suppression/correction digests)
 *
 * Writes an immutable `.lbbackup` file locally, verifies its SHA-256, optionally pushes to
 * off-host storage, and optionally prunes expired local `.lbbackup` files via `expireBackups()`.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync, backup as sqliteOnlineBackup } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { validateProductionDatabaseUrl } from "../db/migrate-production.mjs";
import { assertDisjointPaths, assertPrivateDirectoryMode, assertPrivateFileMode } from "../host/host-config.mjs";
import { encryptBackup, expireBackups, writeBackup } from "./backup.mjs";

const execFileAsync = promisify(execFile);

export const COORDINATED_BUNDLE_SCHEMA = "coordinated-backup-bundle/v1";
export const COORDINATED_BACKUP_RECEIPT_SCHEMA = "coordinated-backup-receipt/v1";

const DEFAULT_RETENTION_DAYS = 14;
const MAX_TREE_BYTES = 16 * 1024 * 1024;
const MAX_TREE_FILES = 2_000;
const MAX_PG_DUMP_BYTES = 48 * 1024 * 1024;
const MAX_SQLITE_BYTES = 16 * 1024 * 1024;
const PLACEHOLDER_RE = /REPLACE_FROM_SECRET_MANAGER|REPLACE_WITH_|CHANGE_ME|PENDING_|UNAPPROVED|TODO_/i;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

export class CoordinatedBackupError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "CoordinatedBackupError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new CoordinatedBackupError(code, message);
}

/**
 * Reads the 32-byte raw (or 64-char hex) encryption key from a strictly verified 0600 non-symlink file.
 */
export function loadBackupKeyFile(keyPath) {
  if (typeof keyPath !== "string" || !isAbsolute(keyPath)) {
    fail("invalid_backup_key_path", "Backup key path must be absolute");
  }
  let fd;
  try {
    fd = openSync(keyPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ELOOP") {
      fail("invalid_backup_key_file", "Backup key file must not be a symlink");
    }
    fail("missing_backup_key_file", "Backup key file is missing or unreadable");
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      fail("invalid_backup_key_file", "Backup key must be a regular file");
    }
    if (process.platform !== "win32") {
      if (st.nlink !== 1) {
        fail("hardlinked_backup_key_file", "Backup key file must not be hardlinked");
      }
      const mode = st.mode & 0o777;
      if (mode !== 0o600) {
        fail(
          "insecure_backup_key_permissions",
          `Backup key file must have exact mode 0600 (found 0${mode.toString(8)})`,
        );
      }
    }
    if (st.size === 32) {
      return readFileSync(fd);
    }
    if (st.size > 0 && st.size <= 128) {
      const text = readFileSync(fd, "utf8").trim();
      if (/^[a-fA-F0-9]{64}$/.test(text)) {
        return Buffer.from(text, "hex");
      }
    }
    fail("invalid_backup_key_length", "Backup key file must contain exactly 32 raw bytes or 64 hex characters");
  } finally {
    closeSync(fd);
  }
}

/**
 * Captures an application-consistent snapshot of the SQLite controls database using SQLite's
 * online backup API (`node:sqlite` `backup()`), never raw `cp`, and validates `PRAGMA integrity_check`.
 */
export async function captureConsistentSqliteBackup(controlsDbPath) {
  assertPrivateDirectoryMode(resolve(controlsDbPath, ".."), "controls directory");
  assertPrivateFileMode(controlsDbPath, 0o600, "controls SQLite database");

  const tempRoot = await mkdtemp(join(tmpdir(), "leaderboard-sqlite-backup-"));
  try {
    await chmod(tempRoot, 0o700);
    const snapshotPath = join(tempRoot, "controls-consistent.sqlite");
    const sourceDb = new DatabaseSync(controlsDbPath, { readOnly: true });
    try {
      sourceDb.exec("PRAGMA busy_timeout = 5000;");
      await sqliteOnlineBackup(sourceDb, snapshotPath);
    } finally {
      sourceDb.close();
    }
    await chmod(snapshotPath, 0o600);

    // Verify snapshot integrity and extract non-secret authority summary (never sessions/oauth/CSRF tokens!)
    const verifyDb = new DatabaseSync(snapshotPath, { readOnly: true });
    let controlsSummary;
    try {
      const checkRow = verifyDb.prepare("PRAGMA integrity_check").get();
      if (checkRow?.integrity_check !== "ok") {
        fail("sqlite_integrity_check_failed", "Consistent SQLite backup failed PRAGMA integrity_check");
      }
      const stateRow = verifyDb.prepare("SELECT document FROM controls_state WHERE id = 1").get();
      const state = stateRow?.document ? JSON.parse(stateRow.document) : {};
      const suppressedActorIds = Object.entries(state.profiles ?? {})
        .filter(([, profile]) => profile?.suppressed === true)
        .map(([actorId]) => actorId)
        .sort();
      const acceptedCorrectionIds = Object.values(state.requests ?? {})
        .filter((req) => req?.status === "accepted")
        .map((req) => String(req.id))
        .sort();
      controlsSummary = {
        revision: Number.isSafeInteger(state.revision) ? state.revision : 0,
        suppressedActorsCount: suppressedActorIds.length,
        suppressedActorsSha256: sha256(JSON.stringify(suppressedActorIds)),
        acceptedCorrectionsCount: acceptedCorrectionIds.length,
        acceptedCorrectionsSha256: sha256(JSON.stringify(acceptedCorrectionIds)),
      };
    } finally {
      verifyDb.close();
    }

    const bytes = await readFile(snapshotPath);
    if (bytes.length === 0 || bytes.length > MAX_SQLITE_BYTES) {
      fail("sqlite_backup_out_of_bounds", "Consistent SQLite backup size is out of bounds");
    }
    return {
      bytes,
      sha256: sha256(bytes),
      controlsSummary,
    };
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

/**
 * Snapshots all regular non-symlink files inside a private 0700 directory tree with
 * bounded file count and byte budgets (never follows symlinks or escapes root).
 */
export async function capturePrivateDirectoryTree(dirPath, label) {
  const realRoot = assertPrivateDirectoryMode(dirPath, label);
  const files = [];
  let totalBytes = 0;

  async function walk(currentDir) {
    const entries = await readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        fail("symlink_in_state_tree", `Refusing symbolic link inside ${label}: ${entry.name}`);
      }
      const fullPath = join(currentDir, entry.name);
      const relPath = relative(realRoot, fullPath).split(sep).join("/");
      if (!relPath || relPath.startsWith("..") || isAbsolute(relPath)) {
        fail("path_escape_detected", `Path escaped ${label}`);
      }
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        if (files.length >= MAX_TREE_FILES) {
          fail("state_tree_file_limit", `${label} exceeded maximum file count (${MAX_TREE_FILES})`);
        }
        let fd;
        try {
          fd = openSync(fullPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
        } catch {
          fail("state_tree_read_failed", `Failed to read regular file in ${label}`);
        }
        let content;
        try {
          const st = fstatSync(fd);
          if (!st.isFile() || st.nlink !== 1) {
            fail("invalid_state_tree_file", `Refusing non-regular or hardlinked file in ${label}`);
          }
          totalBytes += st.size;
          if (totalBytes > MAX_TREE_BYTES) {
            fail("state_tree_byte_limit", `${label} exceeded maximum backup size (${MAX_TREE_BYTES} bytes)`);
          }
          content = readFileSync(fd);
        } finally {
          closeSync(fd);
        }
        files.push({
          path: relPath,
          sha256: sha256(content),
          base64: content.toString("base64"),
        });
      }
    }
  }

  await walk(realRoot);
  const treeDigest = sha256(JSON.stringify(files.map((f) => [f.path, f.sha256])));
  return { files, totalBytes, sha256: treeDigest };
}

/**
 * Extracts retired repository IDs and authoritative tombstone hashes from captured
 * checkpoint-authority JSON files so restore drills can enforce strict retirement precedence.
 */
export function extractRetirementAuthorityMetadata(authorityTree, controlsSummary, retiredRepoRows = []) {
  const tombstones = [];
  const retiredRepoIds = new Set();

  for (const file of authorityTree.files) {
    try {
      const parsed = JSON.parse(Buffer.from(file.base64, "base64").toString("utf8"));
      if (
        parsed &&
        parsed.schemaVersion === "repository-checkpoint-tombstone/v1" &&
        Number.isSafeInteger(parsed.repositoryId)
      ) {
        retiredRepoIds.add(parsed.repositoryId);
        tombstones.push({
          path: file.path,
          repositoryId: parsed.repositoryId,
          operationId: String(parsed.operationId ?? ""),
          policyId: String(parsed.policyId ?? ""),
          authorizationId: String(parsed.authorizationId ?? ""),
          sha256: file.sha256,
        });
      }
    } catch {
      // Non-tombstone metadata files remain preserved verbatim in authorityTree.files.
    }
  }

  for (const row of retiredRepoRows) {
    if (Number.isSafeInteger(Number(row.repository_id))) {
      retiredRepoIds.add(Number(row.repository_id));
    }
  }

  const sortedIds = [...retiredRepoIds].sort((a, b) => a - b);
  return {
    authorityTreeSha256: authorityTree.sha256,
    tombstoneCount: tombstones.length,
    retiredRepositoryIds: sortedIds,
    tombstones,
    controlsSummary,
  };
}

/**
 * Dumps Managed PostgreSQL 17 over mandatory `sslmode=verify-full` using `pg_dump`.
 * Credentials are passed only via child env (never logged or emitted on errors).
 */
export async function defaultDumpPostgres({ databaseUrl, env = process.env, pgDumpBin = "pg_dump" }) {
  const validated = validateProductionDatabaseUrl(databaseUrl, env);
  const childEnv = {
    PATH: env.PATH ?? "/usr/bin:/bin",
    PGSSLMODE: "verify-full",
    PGSSLROOTCERT: validated.caPath,
  };
  try {
    const { stdout } = await execFileAsync(
      pgDumpBin,
      ["--format=plain", "--no-owner", "--no-acl", "--dbname", validated.connectionString],
      {
        env: childEnv,
        encoding: "buffer",
        maxBuffer: MAX_PG_DUMP_BYTES,
        timeout: 600_000,
      },
    );
    if (!Buffer.isBuffer(stdout) || stdout.length === 0) {
      fail("pg_dump_empty", "PostgreSQL dump produced zero bytes");
    }
    return stdout;
  } catch (error) {
    if (error instanceof CoordinatedBackupError) throw error;
    fail("pg_dump_failed", "PostgreSQL dump failed; verify pg_dump availability, verify-full TLS, and read grants");
  }
}

function validateUploadUrl(rawUrl, { allowLoopbackHttp = false } = {}) {
  if (typeof rawUrl !== "string" || !rawUrl.trim() || PLACEHOLDER_RE.test(rawUrl)) {
    fail("invalid_upload_url", "Off-host backup upload URL is missing or placeholder");
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    fail("invalid_upload_url", "Off-host backup upload URL must be valid");
  }
  if (parsed.username || parsed.password || parsed.hash) {
    fail("invalid_upload_url", "Off-host backup upload URL must not embed credentials");
  }
  if (parsed.protocol === "https:") return parsed.href;
  if (allowLoopbackHttp && parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname)) {
    return parsed.href;
  }
  fail("invalid_upload_url", "Off-host backup upload URL must use HTTPS");
}

/**
 * Default off-host HTTPS PUT uploader (compatible with presigned S3/R2/Spaces object URLs
 * or an authenticated HTTPS backup receiver) with SHA-256 integrity header verification.
 */
export async function uploadBackupHttp({
  uploadUrl,
  authToken,
  filePath,
  envelopeSha256,
  fetchImpl = globalThis.fetch,
  allowLoopbackHttp = false,
  timeoutMs = 120_000,
}) {
  const safeBase = validateUploadUrl(uploadUrl, { allowLoopbackHttp });
  const targetUrl = safeBase.endsWith("/") ? `${safeBase}${encodeURIComponent(basename(filePath))}` : safeBase;
  const payload = await readFile(filePath);
  const actualSha = sha256(payload);
  if (envelopeSha256 && actualSha !== envelopeSha256) {
    fail("upload_checksum_mismatch", "Local backup file changed before off-host upload");
  }
  let response;
  try {
    response = await fetchImpl(targetUrl, {
      method: "PUT",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Backup-Sha256": actualSha,
        "User-Agent": "pick-your-ai-leaderboard-backup/1.0",
        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
      },
      body: payload,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    fail("offhost_upload_failed", "Off-host backup upload transport error");
  }
  void response.body?.cancel().catch(() => undefined);
  if (!response.ok) {
    fail("offhost_upload_failed", `Off-host backup storage returned HTTP ${response.status}`);
  }
  return {
    uploaded: true,
    status: response.status,
    etag: response.headers.get("etag") ?? null,
    envelopeSha256: actualSha,
  };
}

/**
 * Executes a full coordinated encrypted backup across SQLite (online backup API), PostgreSQL,
 * checkpoints, and retirement-authority metadata, storing an immutable `.lbbackup` envelope
 * and optionally pushing it off-host and expiring stale local backups.
 */
export async function runCoordinatedBackup({
  controlsDbPath,
  checkpointsDir,
  checkpointAuthorityDir,
  outputDir,
  key,
  databaseUrl = null,
  dumpPostgres = null,
  readRetiredRepos = null,
  configuration = { environment: "production", backupKind: "coordinated" },
  policyVersions = ["policy-v1"],
  watermarks = {},
  retentionDays = DEFAULT_RETENTION_DAYS,
  sourceCutoff = null,
  uploadBackup = null,
  pruneExpired = false,
  now = Date.now,
  env = process.env,
}) {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    fail("invalid_backup_key", "Backup encryption key must be a 32-byte Buffer");
  }
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 1 || retentionDays > 365) {
    fail("invalid_retention_days", "retentionDays must be an integer between 1 and 365");
  }
  if (typeof outputDir !== "string" || !isAbsolute(outputDir)) {
    fail("invalid_output_dir", "Backup output directory must be an absolute path");
  }

  // Enforce strict directory permissions & disjointness before touching any state
  assertDisjointPaths(checkpointsDir, checkpointAuthorityDir, "checkpoints and checkpoint-authority");
  assertDisjointPaths(resolve(controlsDbPath, ".."), checkpointsDir, "controls and checkpoints");
  assertDisjointPaths(resolve(controlsDbPath, ".."), checkpointAuthorityDir, "controls and checkpoint-authority");
  assertPrivateDirectoryMode(outputDir, "backup output directory");

  const capturedAtMs = now();
  const createdAt = new Date(capturedAtMs).toISOString();
  const expiresAt = new Date(capturedAtMs + retentionDays * 86_400_000).toISOString();
  const effectiveSourceCutoff = sourceCutoff ?? createdAt;

  // 1. Application-consistent SQLite backup via online backup API
  const sqliteSnap = await captureConsistentSqliteBackup(controlsDbPath);

  // 2. PostgreSQL dump
  const pgDumpBytes =
    typeof dumpPostgres === "function" ? await dumpPostgres() : await defaultDumpPostgres({ databaseUrl, env });
  if (!Buffer.isBuffer(pgDumpBytes) || pgDumpBytes.length === 0) {
    fail("pg_dump_empty", "PostgreSQL dump returned empty bytes");
  }
  const pgDumpSha256 = sha256(pgDumpBytes);

  // 3. Private collector checkpoints & disjoint retirement-authority tree
  const checkpointsTree = await capturePrivateDirectoryTree(checkpointsDir, "checkpoints directory");
  const authorityTree = await capturePrivateDirectoryTree(checkpointAuthorityDir, "checkpoint-authority directory");
  const retiredRepoRows = typeof readRetiredRepos === "function" ? await readRetiredRepos() : [];
  const retirementAuthority = extractRetirementAuthorityMetadata(
    authorityTree,
    sqliteSnap.controlsSummary,
    retiredRepoRows,
  );

  // 4. Assemble coordinated bundle & encrypt via infra/recovery/backup.mjs
  const coordinatedBundle = {
    schemaVersion: COORDINATED_BUNDLE_SCHEMA,
    capturedAt: createdAt,
    artifacts: {
      postgres: {
        sha256: pgDumpSha256,
        bytes: pgDumpBytes.length,
        base64: pgDumpBytes.toString("base64"),
      },
      sqlite: {
        sha256: sqliteSnap.sha256,
        bytes: sqliteSnap.bytes.length,
        base64: sqliteSnap.bytes.toString("base64"),
      },
      checkpoints: {
        sha256: checkpointsTree.sha256,
        fileCount: checkpointsTree.files.length,
        totalBytes: checkpointsTree.totalBytes,
        files: checkpointsTree.files,
      },
      checkpointAuthority: {
        sha256: authorityTree.sha256,
        fileCount: authorityTree.files.length,
        totalBytes: authorityTree.totalBytes,
        files: authorityTree.files,
      },
      retirementAuthority,
    },
  };
  const bundleBuffer = Buffer.from(JSON.stringify(coordinatedBundle), "utf8");

  const coordinatedWatermarks = {
    ...watermarks,
    capturedAt: createdAt,
    controlsRevision: sqliteSnap.controlsSummary.revision,
    retiredRepositoryIds: retirementAuthority.retiredRepositoryIds,
    checkpointTreeSha256: checkpointsTree.sha256,
    authorityTreeSha256: authorityTree.sha256,
  };

  const envelope = encryptBackup({
    databaseDump: bundleBuffer,
    configuration,
    policyVersions,
    watermarks: coordinatedWatermarks,
    key,
    createdAt,
    expiresAt,
    sourceCutoff: effectiveSourceCutoff,
  });

  const stamp = createdAt.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const filename = `leaderboard-${stamp}-${envelope.dumpSha256.slice(0, 12)}.lbbackup`;
  const targetPath = join(outputDir, filename);
  const writeReceipt = await writeBackup(targetPath, envelope);
  const envelopeFileSha256 = sha256(await readFile(targetPath));

  // 5. Optional off-host push (fail closed if configured and upload fails)
  let offHostReceipt = { uploaded: false };
  if (typeof uploadBackup === "function") {
    offHostReceipt = await uploadBackup({
      filePath: targetPath,
      filename,
      envelopeSha256: envelopeFileSha256,
      dumpSha256: writeReceipt.dumpSha256,
    });
    if (!offHostReceipt || offHostReceipt.uploaded !== true) {
      fail("offhost_upload_unconfirmed", "Off-host backup upload did not confirm receipt");
    }
  }

  // 6. Optional local retention expiry
  let expiryReceipt = null;
  if (pruneExpired) {
    expiryReceipt = await expireBackups(outputDir, { now: createdAt, key });
  }

  return {
    schemaVersion: COORDINATED_BACKUP_RECEIPT_SCHEMA,
    createdAt,
    expiresAt,
    sourceCutoff: effectiveSourceCutoff,
    file: writeReceipt.file,
    filePath: targetPath,
    envelopeSha256: envelopeFileSha256,
    bundleDumpSha256: writeReceipt.dumpSha256,
    artifacts: {
      postgresSha256: pgDumpSha256,
      postgresBytes: pgDumpBytes.length,
      sqliteSha256: sqliteSnap.sha256,
      sqliteBytes: sqliteSnap.bytes.length,
      checkpointsFileCount: checkpointsTree.files.length,
      checkpointsSha256: checkpointsTree.sha256,
      authorityFileCount: authorityTree.files.length,
      authoritySha256: authorityTree.sha256,
      retiredRepositoryCount: retirementAuthority.retiredRepositoryIds.length,
      suppressedActorsCount: sqliteSnap.controlsSummary.suppressedActorsCount,
    },
    offHost: offHostReceipt,
    expiredCount: expiryReceipt ? expiryReceipt.expired.length : 0,
  };
}

export function parseBackupCliArgs(argv) {
  const args = {
    controlsDbPath: process.env.LEADERBOARD_CONTROLS_DB_PATH || "/var/lib/leaderboard/controls/controls.sqlite",
    checkpointsDir: process.env.LEADERBOARD_CHECKPOINTS_DIR || "/var/lib/leaderboard/checkpoints",
    checkpointAuthorityDir:
      process.env.LEADERBOARD_CHECKPOINT_AUTHORITY_DIR || "/var/lib/leaderboard/checkpoint-authority",
    outputDir: process.env.LEADERBOARD_BACKUP_OUTPUT_DIR || "/var/lib/leaderboard/backups",
    keyPath: process.env.LEADERBOARD_BACKUP_KEY_PATH || "/etc/leaderboard/backup/backup-key.bin",
    uploadUrl: process.env.LEADERBOARD_BACKUP_UPLOAD_URL || "",
    retentionDays: Number(process.env.LEADERBOARD_BACKUP_RETENTION_DAYS || DEFAULT_RETENTION_DAYS),
    pruneExpired: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--prune-expired") {
      args.pruneExpired = true;
    } else if (
      [
        "--controls-db",
        "--checkpoints-dir",
        "--authority-dir",
        "--output-dir",
        "--key-path",
        "--upload-url",
        "--retention-days",
      ].includes(flag)
    ) {
      const value = argv[++i];
      if (!value || value.startsWith("--")) fail("invalid_cli_args", `Missing value for ${flag}`);
      if (flag === "--controls-db") args.controlsDbPath = value;
      else if (flag === "--checkpoints-dir") args.checkpointsDir = value;
      else if (flag === "--authority-dir") args.checkpointAuthorityDir = value;
      else if (flag === "--output-dir") args.outputDir = value;
      else if (flag === "--key-path") args.keyPath = value;
      else if (flag === "--upload-url") args.uploadUrl = value;
      else if (flag === "--retention-days") {
        if (!/^[1-9]\d*$/.test(value)) fail("invalid_retention_days", "--retention-days must be a positive integer");
        args.retentionDays = Number(value);
      }
    } else {
      fail("invalid_cli_args", `Unknown flag: ${flag}`);
    }
  }
  return args;
}

async function main(argv = process.argv.slice(2)) {
  const args = parseBackupCliArgs(argv);
  const key = loadBackupKeyFile(args.keyPath);
  const uploadToken = process.env.LEADERBOARD_BACKUP_UPLOAD_TOKEN || "";
  const uploadBackup = args.uploadUrl
    ? ({ filePath, envelopeSha256 }) =>
        uploadBackupHttp({
          uploadUrl: args.uploadUrl,
          authToken: uploadToken || undefined,
          filePath,
          envelopeSha256,
        })
    : null;

  const receipt = await runCoordinatedBackup({
    controlsDbPath: args.controlsDbPath,
    checkpointsDir: args.checkpointsDir,
    checkpointAuthorityDir: args.checkpointAuthorityDir,
    outputDir: args.outputDir,
    key,
    databaseUrl: process.env.BACKUP_DATABASE_URL || process.env.DATABASE_URL,
    retentionDays: args.retentionDays,
    uploadBackup,
    pruneExpired: args.pruneExpired,
    env: process.env,
  });
  // Emit sanitized receipt only (zero plaintext dumps, keys, or connection URIs)
  console.info(JSON.stringify(receipt, null, 2));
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
    const safeCode = error instanceof CoordinatedBackupError ? error.code : "coordinated_backup_failed";
    console.error(`run-coordinated-backup: ${safeCode}`);
    process.exitCode = 1;
  });
}
