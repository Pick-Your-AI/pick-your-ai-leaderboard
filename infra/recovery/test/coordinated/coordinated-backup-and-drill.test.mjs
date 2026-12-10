import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ControlStore } from "../../../../apps/controls/src/store.mjs";
import { FileCheckpointStore } from "../../../../packages/github/dist/index.js";
import { runProductionMigrations } from "../../../db/migrate-production.mjs";
import {
  COORDINATED_BACKUP_RECEIPT_SCHEMA,
  CoordinatedBackupError,
  buildPgEnvFromValidatedUrl,
  loadBackupKeyFile,
  runCoordinatedBackup,
  uploadBackupHttp,
} from "../../run-coordinated-backup.mjs";
import {
  RESTORE_DRILL_EVIDENCE_SCHEMA,
  buildPostgresApplyRetirementSql,
  buildPostgresDenyReadersSql,
  runRestoreDrill,
} from "../../run-restore-drill.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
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

test("runCoordinatedBackup captures SQLite online backup + PG dump + real FileCheckpointStore + retirement authority, uploads off-host, and runRestoreDrill enforces reader-denied & current authority precedence", async (t) => {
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

  // 1. Seed a live ControlStore with PUBLISHED visible actor 8001, accepted claim-1, AND private sessions/oauth tokens
  const controlsDbPath = join(controlsDir, "controls.sqlite");
  const store = new ControlStore(controlsDbPath);
  t.after(() => {
    try {
      store.close();
    } catch {
      // Already closed
    }
  });
  store.transaction(
    (state) => {
      state.revision = 4;
      state.sessions = {
        "hash-session-1": { actorId: "8001", csrf: "private-csrf-must-not-leak", expires: 999999999 },
      };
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
    },
    { publish: true },
  );
  // Prove actor 8001 WAS genuinely published into controls_publication before backup!
  assert.equal(
    store.publicSnapshot().profiles.some((p) => p.actorId === "8001"),
    true,
  );

  // 2. Seed checkpoints & retirement tombstone via the REAL FileCheckpointStore contract
  const checkpointStore = new FileCheckpointStore(checkpointsDir, { tombstoneDirectory: authorityDir });
  await checkpointStore.forRepository(2001).save("issues", { page: 1 });
  await checkpointStore.forRepository(2002).save("issues", { page: 3 });
  await checkpointStore.forRepository(9999).retire({
    operationId: "retire-9999",
    policyId: "retention-policy-v1",
    authorizationId: "auth-9999",
  });

  // 3. Create 0600 32-byte backup encryption key file
  const keyPath = join(root, "backup-key.bin");
  const rawKey = randomBytes(32);
  await writeFile(keyPath, rawKey, { mode: 0o600 });
  await chmod(keyPath, 0o600);
  const loadedKey = loadBackupKeyFile(keyPath);
  assert.deepEqual(loadedKey, rawKey);

  // Reject overlapping backup output directory inside checkpoints state directory
  await assert.rejects(
    () =>
      runCoordinatedBackup({
        controlsDbPath,
        checkpointsDir,
        checkpointAuthorityDir: authorityDir,
        outputDir: checkpointsDir,
        key: loadedKey,
        dumpPostgres: async () => Buffer.from("-- empty\n"),
        readRetiredRepos: async () => [],
      }),
    (err) => err?.code === "overlapping_state_paths",
  );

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

  // Reject placeholder upload token before touching network
  await assert.rejects(
    () =>
      uploadBackupHttp({
        uploadUrl,
        authToken: "REPLACE_FROM_SECRET_MANAGER",
        filePath: keyPath,
        envelopeSha256: "a".repeat(64),
        allowLoopbackHttp: true,
      }),
    (err) => err instanceof CoordinatedBackupError && err.code === "invalid_upload_token",
  );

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
  let reconciledStoreSnapshot = null;
  let activeRepo2001Payload = null;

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
    reconcileSources: async ({
      controlsStore: restoredStore,
      checkpointsDir: restoredCp,
      authorityDir: restoredAuth,
      retiredRepositoryIds,
    }) => {
      assert.deepEqual(retiredRepositoryIds, [2002, 9999]);
      // Verify restored publicSnapshot() genuinely excludes suppressed actor 8001 and retains actor 8002
      reconciledStoreSnapshot = restoredStore.publicSnapshot();
      // Verify real FileCheckpointStore enforces retirement on 2002 & 9999 while keeping 2001 active
      const restoredCheckpointStore = new FileCheckpointStore(restoredCp, { tombstoneDirectory: restoredAuth });
      activeRepo2001Payload = await restoredCheckpointStore.forRepository(2001).load("issues");
      await assert.rejects(() => restoredCheckpointStore.forRepository(2002).assertActive(), /retired/i);
      await assert.rejects(() => restoredCheckpointStore.forRepository(9999).assertActive(), /retired/i);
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
  assert.equal(
    reconciledStoreSnapshot.profiles.some((p) => p.actorId === "8001"),
    false,
  );
  assert.equal(
    reconciledStoreSnapshot.profiles.some((p) => p.actorId === "8002"),
    true,
  );
  assert.deepEqual(activeRepo2001Payload, { page: 1 });
  assert.deepEqual(pgDrillEvents, [
    "assert_empty_pg",
    "deny_pg_readers",
    "restore_pg",
    "deny_pg_readers",
    "apply_pg_retirements",
    "reconcile_sources",
  ]);

  // 6. Un-reconciled restore drill with empty authority overlay reports null for unmeasured precedence & RTO
  const unreconciledEvidence = await runRestoreDrill({
    backupPath: backupReceipt.filePath,
    key: loadedKey,
    expectedDumpSha256: backupReceipt.bundleDumpSha256,
    observedSourceCutoff: new Date(drillNowMs).toISOString(),
    now: () => drillNowMs,
    currentAuthority: {},
    assertEmptyPostgres: async () => {},
    denyPostgresReaders: async () => {},
    restorePostgres: async () => {},
    applyPostgresRetirements: async () => {},
    inspectPostgresState: async () => ({ publicRepositoriesCount: 0, retiredRepoIds: [9999] }),
  });
  assert.equal(unreconciledEvidence.readersReleasedAfterReconciliation, false);
  assert.equal(unreconciledEvidence.suppressionPrecedenceVerified, null);
  assert.equal(unreconciledEvidence.correctionPrecedenceVerified, null);
  assert.equal(unreconciledEvidence.retirementAuthorityPrecedenceVerified, true); // pre-backup 9999 verified in PG + FS
  assert.equal(unreconciledEvidence.measurements.recoveryMilliseconds, null);
  assert.equal(unreconciledEvidence.measurements.withinRtoTarget, null);
  assert.equal(unreconciledEvidence.measurements.sourceReconciliationRequired, true);
  assert.ok(unreconciledEvidence.measurements.restorePhaseMilliseconds >= 0);

  // 7. When retired repos exist (pre-backup 9999) and PG retirement table is absent/unmeasured (retiredRepoIds: null), fail closed!
  await assert.rejects(
    () =>
      runRestoreDrill({
        backupPath: backupReceipt.filePath,
        key: loadedKey,
        expectedDumpSha256: backupReceipt.bundleDumpSha256,
        observedSourceCutoff: new Date(drillNowMs).toISOString(),
        now: () => drillNowMs,
        currentAuthority: {},
        assertEmptyPostgres: async () => {},
        denyPostgresReaders: async () => {},
        restorePostgres: async () => {},
        applyPostgresRetirements: async () => {},
        inspectPostgresState: async () => ({ publicRepositoriesCount: 0, retiredRepoIds: null }),
      }),
    /Restored state does not match the expected/,
  );
});

test("restore-drill PostgreSQL SQL satisfies real repository_access & repository_retirements schema constraints and buildPgEnvFromValidatedUrl keeps credentials off argv", async (t) => {
  const engine = new PGlite();
  t.after(() => engine.close());
  const db = createPgliteAdapter(engine);
  await runProductionMigrations({ db, apply: true, log: () => {} });

  await db.query(
    `INSERT INTO leaderboard_ingestion.repository_access (repository_id, installation_id, state, generation)
     VALUES (2001, 77, 'public', 1), (2002, 77, 'public', 2)`,
  );

  // Execute real deny-readers SQL -> transitions both rows cleanly to 'unavailable' WITHOUT fabricating a generation bump
  await db.exec(buildPostgresDenyReadersSql());
  const denied = await db.query(
    `SELECT repository_id, state, generation FROM leaderboard_ingestion.repository_access ORDER BY repository_id`,
  );
  assert.deepEqual(
    denied.rows.map((r) => ({ id: Number(r.repository_id), state: r.state, generation: Number(r.generation) })),
    [
      { id: 2001, state: "unavailable", generation: 1 },
      { id: 2002, state: "unavailable", generation: 2 },
    ],
  );

  // Execute real retirement SQL -> records immutable repository_retirements row at real source generation 2 -> 3
  await db.exec(
    buildPostgresApplyRetirementSql({
      repositoryId: 2002,
      operationId: "retire-2002-post-backup",
      policyId: "retention-policy-v1",
      authorizationId: "owner-retirement-receipt",
      operatorId: "restore-drill-operator",
    }),
  );
  const retiredRows = await db.query(
    `SELECT operation_id, repository_id, expected_generation, source_generation, policy_version
       FROM leaderboard_ingestion.repository_retirements`,
  );
  assert.equal(retiredRows.rows.length, 1);
  assert.equal(Number(retiredRows.rows[0].repository_id), 2002);
  assert.equal(Number(retiredRows.rows[0].expected_generation), 2);
  assert.equal(Number(retiredRows.rows[0].source_generation), 3);
  assert.equal(retiredRows.rows[0].policy_version, "retention-policy-v1");

  // Re-running retirement SQL for same repository with identical binding is idempotent
  await db.exec(
    buildPostgresApplyRetirementSql({
      repositoryId: 2002,
      operationId: "retire-2002-post-backup",
      policyId: "retention-policy-v1",
      authorizationId: "owner-retirement-receipt",
      operatorId: "restore-drill-operator",
    }),
  );

  // Conflicting operation ID on an already-retired repository fails closed (retirement_operation_conflict)
  await assert.rejects(
    () =>
      db.exec(
        buildPostgresApplyRetirementSql({
          repositoryId: 2002,
          operationId: "conflicting-operation-id",
          policyId: "retention-policy-v1",
          authorizationId: "owner-retirement-receipt",
          operatorId: "restore-drill-operator",
        }),
      ),
    /retirement_operation_conflict/,
  );

  // Mismatched expectedGeneration (both lower/higher than real seeded generation = 1) fails closed
  for (const wrongGen of [2, 5]) {
    await assert.rejects(
      () =>
        db.exec(
          buildPostgresApplyRetirementSql({
            repositoryId: 2001,
            operationId: `retire-2001-wrong-${wrongGen}`,
            policyId: "retention-policy-v1",
            authorizationId: "owner-retirement-receipt",
            operatorId: "restore-drill-operator",
            expectedGeneration: wrongGen,
          }),
        ),
      /retirement_generation_changed/,
    );
  }

  // Exact matching real source expectedGeneration === 1 succeeds after deny -> retire and writes 1 -> 2
  await db.exec(
    buildPostgresApplyRetirementSql({
      repositoryId: 2001,
      operationId: "retire-2001-exact",
      policyId: "retention-policy-v1",
      authorizationId: "owner-retirement-receipt",
      operatorId: "restore-drill-operator",
      expectedGeneration: 1,
    }),
  );
  const retired2001 = await db.query(
    `SELECT expected_generation, source_generation FROM leaderboard_ingestion.repository_retirements WHERE repository_id = 2001`,
  );
  assert.equal(Number(retired2001.rows[0].expected_generation), 1);
  assert.equal(Number(retired2001.rows[0].source_generation), 2);

  // Unknown repository fails closed with retirement_repository_unknown (never silent no-op)
  await assert.rejects(
    () =>
      db.exec(
        buildPostgresApplyRetirementSql({
          repositoryId: 777777,
          operationId: "retire-unknown",
          policyId: "retention-policy-v1",
          authorizationId: "owner-retirement-receipt",
          operatorId: "restore-drill-operator",
        }),
      ),
    /retirement_repository_unknown/,
  );

  // Empty/unmigrated DB missing repository_retirements table fails closed with repository_retirements_table_missing
  const emptyEngine = new PGlite();
  t.after(() => emptyEngine.close());
  await assert.rejects(
    () =>
      emptyEngine.exec(
        buildPostgresApplyRetirementSql({
          repositoryId: 2001,
          operationId: "retire-missing-table",
          policyId: "retention-policy-v1",
          authorizationId: "owner-retirement-receipt",
          operatorId: "restore-drill-operator",
        }),
      ),
    /repository_retirements_table_missing/,
  );

  // Verify buildPgEnvFromValidatedUrl extracts credentials strictly to PG* env vars
  const pgEnv = buildPgEnvFromValidatedUrl({
    connectionString:
      "postgresql://lb_app:p%40ssword123@db.internal.example:25060/leaderboard_prod?sslmode=verify-full",
    caPath: "/etc/leaderboard/tls/ca-certificate.crt",
  });
  assert.equal(pgEnv.PGHOST, "db.internal.example");
  assert.equal(pgEnv.PGPORT, "25060");
  assert.equal(pgEnv.PGDATABASE, "leaderboard_prod");
  assert.equal(pgEnv.PGUSER, "lb_app");
  assert.equal(pgEnv.PGPASSWORD, "p@ssword123");
  assert.equal(pgEnv.PGSSLMODE, "verify-full");
  assert.equal(pgEnv.PGSSLROOTCERT, "/etc/leaderboard/tls/ca-certificate.crt");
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
    "InaccessiblePaths=/etc/leaderboard/tls /etc/leaderboard/secrets.env /etc/leaderboard/runtime.env /etc/leaderboard/nginx-origin-secret.conf /etc/leaderboard/github-app.pem",
    "UMask=0077",
    "NoNewPrivileges=true",
  ]) {
    assert.ok(service.includes(directive), `leaderboard-backup.service missing ${directive}`);
  }
  assert.ok(service.includes("LEADERBOARD_BACKUP_UPLOAD_TOKEN"));
  assert.ok(timer.includes("OnCalendar="));
  assert.ok(timer.includes("Unit=leaderboard-backup.service"));
  assert.ok(envExample.includes("sslmode=verify-full"));
  assert.ok(envExample.includes("/etc/leaderboard/backup/backup-key.bin"));
  assert.ok(envExample.includes("LEADERBOARD_BACKUP_UPLOAD_TOKEN=REPLACE_FROM_SECRET_MANAGER"));
});
