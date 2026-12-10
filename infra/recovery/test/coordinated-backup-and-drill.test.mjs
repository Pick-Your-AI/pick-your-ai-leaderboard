import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ControlStore } from "../../../apps/controls/src/store.mjs";
import {
  COORDINATED_BACKUP_RECEIPT_SCHEMA,
  loadBackupKeyFile,
  runCoordinatedBackup,
  uploadBackupHttp,
} from "../run-coordinated-backup.mjs";
import { RESTORE_DRILL_EVIDENCE_SCHEMA, runRestoreDrill } from "../run-restore-drill.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

test("runCoordinatedBackup captures SQLite online backup + PG dump + checkpoints + retirement authority, uploads off-host, and runRestoreDrill enforces reader-denied & current authority precedence", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "leaderboard-coord-backup-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const controlsDir = join(root, "controls");
  const checkpointsDir = join(root, "checkpoints");
  const authorityDir = join(root, "checkpoint-authority");
  const backupOutDir = join(root, "backups");
  for (const dir of [controlsDir, checkpointsDir, authorityDir, backupOutDir]) {
    await mkdir(dir, { mode: 0o700 });
    await chmod(dir, 0o700);
  }

  // 1. Seed a live ControlStore with visible actor 8001, accepted claim-1, AND private sessions/oauth tokens
  const controlsDbPath = join(controlsDir, "controls.sqlite");
  const store = new ControlStore(controlsDbPath);
  t.after(() => {
    try {
      store.close();
    } catch {
      // Already closed
    }
  });
  store.transaction((state) => {
    state.revision = 4;
    state.sessions = { "hash-session-1": { actorId: "8001", csrf: "private-csrf-must-not-leak", expires: 999999999 } };
    state.oauth = { "hash-oauth-1": { verifier: "private-pkce-verifier", expires: 999999999 } };
    state.profiles = {
      8001: { public: true, suppressed: false, bio: "Public bio before suppression", highlights: [] },
      8002: { public: true, suppressed: false, bio: "Still public actor", highlights: [] },
    };
    state.requests = {
      "claim-1": {
        id: "claim-1",
        owner: "8001",
        status: "accepted",
        locator: "https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/1",
        category: "mentoring",
        scope: { organization: "Pick-Your-AI" },
        policyVersion: "policy-v1",
        collaborators: {},
        participantConsent: { state: "consented", reviewedBy: "5001", reviewedAt: 1000, receiptId: "consent-1" },
        evidenceIntake: { state: "verified", reviewedBy: "5001", reviewedAt: 1000, receiptId: "intake-1" },
      },
    };
  });

  // 2. Seed checkpoints (repo-2001 active, repo-2002 active at backup time but retired AFTER backup!)
  await mkdir(join(checkpointsDir, "repo-2001"), { mode: 0o700 });
  await mkdir(join(checkpointsDir, "repo-2002"), { mode: 0o700 });
  await writeFile(join(checkpointsDir, "repo-2001", "issues.json"), JSON.stringify({ page: 1 }), { mode: 0o600 });
  await writeFile(join(checkpointsDir, "repo-2002", "issues.json"), JSON.stringify({ page: 3 }), { mode: 0o600 });

  // Seed existing pre-backup retirement tombstone for repo-9999
  await writeFile(
    join(authorityDir, "repo-9999.tombstone.json"),
    JSON.stringify({
      schemaVersion: "repository-checkpoint-tombstone/v1",
      repositoryId: 9999,
      operationId: "retire-9999",
      policyId: "retention-policy/v1",
      authorizationId: "auth-9999",
    }),
    { mode: 0o600 },
  );

  // 3. Create 0600 32-byte backup encryption key file
  const keyPath = join(root, "backup-key.bin");
  const rawKey = randomBytes(32);
  await writeFile(keyPath, rawKey, { mode: 0o600 });
  await chmod(keyPath, 0o600);
  const loadedKey = loadBackupKeyFile(keyPath);
  assert.deepEqual(loadedKey, rawKey);

  // 4. Mock off-host HTTPS/loopback receiver verifying PUT + X-Backup-Sha256
  const uploadedObjects = [];
  const uploadServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    uploadedObjects.push({
      method: req.method,
      url: req.url,
      auth: req.headers.authorization,
      sha256: req.headers["x-backup-sha256"],
      bytes: Buffer.concat(chunks).length,
    });
    res.writeHead(201, { etag: '"offhost-etag-1"' });
    res.end();
  });
  await new Promise((resolveListen) => uploadServer.listen(0, "127.0.0.1", resolveListen));
  t.after(() => new Promise((resolveClose) => uploadServer.close(resolveClose)));
  const uploadUrl = `http://127.0.0.1:${uploadServer.address().port}/backups/`;

  const backupNowMs = Date.parse("2026-12-09T03:15:00.000Z");
  const pgDumpBytes = Buffer.from(
    "-- synthetic pg_dump\nCREATE TABLE restored_demo (id int);\nINSERT INTO restored_demo VALUES (1);\n",
    "utf8",
  );

  // Run coordinated backup while ControlStore is STILL OPEN (proving online SQLite backup API safety!)
  const backupReceipt = await runCoordinatedBackup({
    controlsDbPath,
    checkpointsDir,
    checkpointAuthorityDir: authorityDir,
    outputDir: backupOutDir,
    key: loadedKey,
    dumpPostgres: async () => pgDumpBytes,
    readRetiredRepos: async () => [{ repository_id: 9999 }],
    retentionDays: 14,
    now: () => backupNowMs,
    uploadBackup: ({ filePath, envelopeSha256 }) =>
      uploadBackupHttp({
        uploadUrl,
        authToken: "offhost-upload-token-1234567890",
        filePath,
        envelopeSha256,
        allowLoopbackHttp: true,
      }),
    pruneExpired: true,
  });

  assert.equal(backupReceipt.schemaVersion, COORDINATED_BACKUP_RECEIPT_SCHEMA);
  assert.equal(backupReceipt.offHost.uploaded, true);
  assert.equal(backupReceipt.artifacts.checkpointsFileCount, 2);
  assert.equal(backupReceipt.artifacts.authorityFileCount, 1);
  assert.equal(backupReceipt.artifacts.retiredRepositoryCount, 1);
  assert.equal(uploadedObjects.length, 1);
  assert.equal(uploadedObjects[0].method, "PUT");
  assert.equal(uploadedObjects[0].sha256, backupReceipt.envelopeSha256);

  // Confirm backup receipt leaks zero private tokens or dump SQL
  const receiptText = JSON.stringify(backupReceipt);
  assert.ok(!receiptText.includes("private-csrf"));
  assert.ok(!receiptText.includes("private-pkce"));
  assert.ok(!receiptText.includes("restored_demo"));

  // 5. Execute isolated restore drill 2 hours later WITH post-backup suppression, reversal, and retirement!
  const drillNowMs = Date.parse("2026-12-09T05:15:00.000Z");
  const pgDrillEvents = [];
  let pgReadersDenied = false;
  let pgRestoredBytes = null;
  let pgAppliedRetirements = null;

  const drillEvidence = await runRestoreDrill({
    backupPath: backupReceipt.filePath,
    key: loadedKey,
    expectedDumpSha256: backupReceipt.bundleDumpSha256,
    observedSourceCutoff: new Date(drillNowMs).toISOString(),
    now: () => drillNowMs,
    currentAuthority: {
      suppressedActorIds: ["8001"],
      reversedRequestIds: ["claim-1"],
      retiredRepositories: [{ repositoryId: 2002, operationId: "retire-2002-post-backup" }],
      expectedPostgresState: { readersDenied: true, retiredRepoIds: [2002, 9999] },
    },
    assertEmptyPostgres: async () => {
      pgDrillEvents.push("assert_empty_pg");
    },
    denyPostgresReaders: async () => {
      pgReadersDenied = true;
      pgDrillEvents.push("deny_pg_readers");
    },
    restorePostgres: async (bytes) => {
      assert.equal(pgReadersDenied, true, "Readers MUST be denied before PG restore");
      pgRestoredBytes = bytes;
      pgDrillEvents.push("restore_pg");
    },
    applyPostgresRetirements: async (payload) => {
      assert.equal(pgReadersDenied, true, "Readers MUST remain denied during retirement reapplication");
      pgAppliedRetirements = payload;
      pgDrillEvents.push("apply_pg_retirements");
    },
    inspectPostgresState: async () => ({
      readersDenied: pgReadersDenied,
      retiredRepoIds: [2002, 9999],
    }),
    reconcileSources: async ({ retiredRepositoryIds }) => {
      assert.deepEqual(retiredRepositoryIds, [2002, 9999]);
      pgDrillEvents.push("reconcile_sources");
      return { reconciled: true };
    },
  });

  assert.equal(drillEvidence.schemaVersion, RESTORE_DRILL_EVIDENCE_SCHEMA);
  assert.equal(drillEvidence.issue, "#103");
  assert.equal(drillEvidence.readersStartedDenied, true);
  assert.equal(drillEvidence.readersReleasedAfterReconciliation, true);
  assert.equal(drillEvidence.suppressionPrecedenceVerified, true);
  assert.equal(drillEvidence.correctionPrecedenceVerified, true);
  assert.equal(drillEvidence.retirementAuthorityPrecedenceVerified, true);
  assert.equal(drillEvidence.retiredRepositoryCount, 2);
  assert.equal(drillEvidence.measurements.withinRtoTarget, true);
  assert.equal(drillEvidence.measurements.withinRpoTarget, true);
  assert.equal(drillEvidence.measurements.sourceGapMilliseconds, 2 * 3_600_000);
  assert.equal(drillEvidence.measurements.restoredSnapshotLoss, 0);
  assert.equal(drillEvidence.measurements.privacyAndRetirementLoss, 0);
  assert.deepEqual(pgRestoredBytes, pgDumpBytes);
  assert.deepEqual(pgAppliedRetirements.suppressedActorIds, ["8001"]);
  assert.deepEqual(pgDrillEvents, [
    "assert_empty_pg",
    "deny_pg_readers",
    "restore_pg",
    "deny_pg_readers",
    "apply_pg_retirements",
    "reconcile_sources",
  ]);
});

test("coordinated backup systemd service, timer, and backup.env.example enforce isolation and hardening", async () => {
  const service = await readFile(join(REPO_ROOT, "infra/recovery/leaderboard-backup.service"), "utf8");
  const timer = await readFile(join(REPO_ROOT, "infra/recovery/leaderboard-backup.timer"), "utf8");
  const envExample = await readFile(join(REPO_ROOT, "infra/recovery/backup.env.example"), "utf8");

  for (const directive of [
    "Type=oneshot",
    "EnvironmentFile=/etc/leaderboard/backup/backup.env",
    "infra/recovery/run-coordinated-backup.mjs",
    "ProtectSystem=strict",
    "ReadWritePaths=/var/lib/leaderboard/backups",
    "UMask=0077",
    "NoNewPrivileges=true",
  ]) {
    assert.ok(service.includes(directive), `leaderboard-backup.service missing ${directive}`);
  }
  assert.ok(timer.includes("OnCalendar="));
  assert.ok(timer.includes("Unit=leaderboard-backup.service"));
  assert.ok(envExample.includes("sslmode=verify-full"));
  assert.ok(envExample.includes("/etc/leaderboard/backup/backup-key.bin"));
});
