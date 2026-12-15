import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ControlStore } from "../../../apps/controls/src/store.mjs";
import {
  ControlsExpiryCliError,
  buildScheduledReceiptId,
  parseExpiryCliArgs,
  runControlsExpiryJob,
} from "../run-controls-expiry.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

async function createControlsFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "leaderboard-expiry-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const controlsDir = join(root, "controls");
  await mkdir(controlsDir, { mode: 0o700 });
  await chmod(controlsDir, 0o700);
  const dbPath = join(controlsDir, "controls.sqlite");

  const store = new ControlStore(dbPath);
  store.transaction((state) => {
    state.sessions = {
      "expired-1": { actorId: "8001", csrf: "secret-csrf-expired", expires: 1_000 },
      "expired-2": { actorId: "8002", csrf: "secret-csrf-boundary", expires: 2_000 },
      "live-1": { actorId: "8003", csrf: "secret-csrf-live", expires: 5_000 },
    };
    state.oauth = {
      "oauth-expired": { verifier: "secret-pkce-expired", expires: 1_500 },
      "oauth-live": { verifier: "secret-pkce-live", expires: 6_000 },
    };
  });
  store.close();
  await chmod(dbPath, 0o600);
  return { root, controlsDir, dbPath };
}

test("runControlsExpiryJob prunes expired sessions/OAuth handshakes idempotently and enforces permissions & authorization", async (t) => {
  const { dbPath } = await createControlsFixture(t);

  // 1. Unauthorized invocation fails closed without deleting anything
  await assert.rejects(
    () =>
      runControlsExpiryJob({
        controlsDbPath: dbPath,
        receiptId: "scheduled-run-1",
        cutoff: 2_000,
        authorized: false,
        now: () => 2_500,
      }),
    /authentication_expiry_not_authorized/,
  );

  // 2. Permissive SQLite file mode fails closed
  await chmod(dbPath, 0o644);
  await assert.rejects(
    () =>
      runControlsExpiryJob({
        controlsDbPath: dbPath,
        receiptId: "scheduled-run-1",
        cutoff: 2_000,
        authorized: true,
        now: () => 2_500,
      }),
    /must have mode 0600/,
  );
  await chmod(dbPath, 0o600);

  // 3. Authorized run deletes expired records and returns minimized receipt
  const receipt = await runControlsExpiryJob({
    controlsDbPath: dbPath,
    receiptId: "scheduled-run-1",
    cutoff: 2_000,
    authorized: true,
    now: () => 2_500,
  });
  assert.equal(receipt.schemaVersion, "authentication-expiry/v1");
  assert.equal(receipt.receiptId, "scheduled-run-1");
  assert.equal(receipt.sessions, 2);
  assert.equal(receipt.oauth, 1);
  assert.ok(!JSON.stringify(receipt).includes("secret-csrf"));
  assert.ok(!JSON.stringify(receipt).includes("secret-pkce"));

  // 4. Re-running with identical receiptId + cutoff is idempotent
  const replay = await runControlsExpiryJob({
    controlsDbPath: dbPath,
    receiptId: "scheduled-run-1",
    cutoff: 2_000,
    authorized: true,
    now: () => 3_000,
  });
  assert.deepEqual(replay, receipt);

  // Verify live records survived intact
  const verify = new ControlStore(dbPath);
  try {
    assert.deepEqual(Object.keys(verify.read().sessions), ["live-1"]);
    assert.deepEqual(Object.keys(verify.read().oauth), ["oauth-live"]);
  } finally {
    verify.close();
  }

  // 5. Sub-second receipt IDs stay distinct so rapid calls never collide on cutoff
  assert.notEqual(buildScheduledReceiptId(1_700_000_000_001), buildScheduledReceiptId(1_700_000_000_002));

  // 6. skipIfEmpty avoids consuming receipt budget when nothing is expired, while still failing closed if unauthorized
  await assert.rejects(
    () =>
      runControlsExpiryJob({
        controlsDbPath: dbPath,
        receiptId: "scheduled-noop-unauth",
        cutoff: 2_500,
        authorized: false,
        skipIfEmpty: true,
        now: () => 3_000,
      }),
    /authentication_expiry_not_authorized/,
  );
  const noopResult = await runControlsExpiryJob({
    controlsDbPath: dbPath,
    receiptId: "scheduled-noop-2",
    cutoff: 2_500,
    authorized: true,
    skipIfEmpty: true,
    now: () => 3_000,
  });
  assert.equal(noopResult.skipped, true);
  assert.equal(noopResult.reason, "no_expired_records");
  const verifyReceipts = new ControlStore(dbPath);
  try {
    assert.equal(Object.hasOwn(verifyReceipts.read().authenticationExpiryReceipts, "scheduled-noop-2"), false);
  } finally {
    verifyReceipts.close();
  }
});

test("run-controls-expiry.mjs CLI requires --authorize, prints sanitized receipt JSON, and rejects future cutoffs", async (t) => {
  const { dbPath } = await createControlsFixture(t);

  assert.throws(
    () => parseExpiryCliArgs(["--controls-db", dbPath, "--cutoff", "99999999999999"], { now: () => 10_000 }),
    (err) => err instanceof ControlsExpiryCliError && err.code === "future_cutoff_forbidden",
  );

  // Without --authorize -> exit 1
  const unauth = spawn(
    process.execPath,
    [join(REPO_ROOT, "infra/retention/run-controls-expiry.mjs"), "--controls-db", dbPath, "--cutoff", "2000"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let unauthErr = "";
  unauth.stderr.on("data", (d) => {
    unauthErr += d.toString("utf8");
  });
  assert.equal(await new Promise((r) => unauth.once("exit", r)), 1);
  assert.match(unauthErr, /authorization_required/);

  // With --authorize -> exit 0 and clean JSON receipt
  const auth = spawn(
    process.execPath,
    [
      join(REPO_ROOT, "infra/retention/run-controls-expiry.mjs"),
      "--controls-db",
      dbPath,
      "--receipt-id",
      "cli-run-01",
      "--cutoff",
      "2000",
      "--authorize",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  auth.stdout.on("data", (d) => {
    stdout += d.toString("utf8");
  });
  assert.equal(await new Promise((r) => auth.once("exit", r)), 0);
  const parsed = JSON.parse(stdout.trim());
  assert.equal(parsed.receiptId, "cli-run-01");
  assert.equal(parsed.sessions, 2);
  assert.equal(parsed.oauth, 1);
  assert.ok(!stdout.includes("secret-csrf"));
});

test("auth-expiry systemd service and timer enforce least privilege and network isolation", async () => {
  const service = await readFile(join(REPO_ROOT, "infra/retention/leaderboard-auth-expiry.service"), "utf8");
  const timer = await readFile(join(REPO_ROOT, "infra/retention/leaderboard-auth-expiry.timer"), "utf8");
  for (const directive of [
    "Type=oneshot",
    "User=leaderboard",
    "Group=leaderboard",
    "infra/retention/run-controls-expiry.mjs",
    "--authorize --skip-if-empty",
    "ProtectSystem=strict",
    "ReadWritePaths=/var/lib/leaderboard/controls",
    "/var/lib/leaderboard/backups",
    "PrivateNetwork=true",
    "NoNewPrivileges=true",
    "UMask=0077",
  ]) {
    assert.ok(service.includes(directive), `leaderboard-auth-expiry.service missing ${directive}`);
  }
  assert.ok(timer.includes("OnCalendar=*-*-* 04:00:00 UTC"));
  assert.ok(timer.includes("Unit=leaderboard-auth-expiry.service"));
});

test(
  "runControlsExpiryJob fails before expiring anything when another uid owns the controls database",
  {
    skip: process.platform === "win32" || typeof process.getuid !== "function",
  },
  async (t) => {
    const { dbPath } = await createControlsFixture(t);
    const before = await readFile(dbPath);
    await assert.rejects(
      () =>
        runControlsExpiryJob({
          controlsDbPath: dbPath,
          receiptId: "foreign-owner-run",
          cutoff: 2_000,
          authorized: true,
          now: () => 2_500,
          getuid: () => process.getuid() + 1,
        }),
      (error) => error instanceof ControlsExpiryCliError && error.code === "controls_db_not_owned",
    );
    assert.deepEqual(await readFile(dbPath), before, "nothing is written when ownership does not match");

    const receipt = await runControlsExpiryJob({
      controlsDbPath: dbPath,
      receiptId: "own-owner-run",
      cutoff: 2_000,
      authorized: true,
      now: () => 2_500,
    });
    assert.equal(receipt.receiptId, "own-owner-run");
  },
);
