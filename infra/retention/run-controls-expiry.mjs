#!/usr/bin/env node
/**
 * Scheduled authentication-state retention CLI (docs/OPERATIONS_PLAN.md).
 *
 * Wraps `expireControlsAuthentication` (`infra/retention/controls-expiry.mjs`) to prune
 * expired OAuth handshakes (`oauth`) and browser sessions (`sessions`) from the private
 * SQLite controls store with minimized, idempotent `authentication-expiry/v1` receipts.
 *
 * Security invariants:
 *   - Enforces exact 0700 controls dir and 0600 non-symlink SQLite DB (+ companion files).
 *   - Fails closed unless explicitly authorized (`--authorize` flag).
 *   - Never prints session tokens, CSRF tokens, or OAuth PKCE verifiers.
 */
import { realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { ControlStore } from "../../apps/controls/src/store.mjs";
import { assertPrivateDirectoryMode, assertPrivateFileMode } from "../host/host-config.mjs";
import { expireControlsAuthentication } from "./controls-expiry.mjs";

const RECEIPT_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export class ControlsExpiryCliError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "ControlsExpiryCliError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new ControlsExpiryCliError(code, message);
}

export function buildScheduledReceiptId(cutoffMs) {
  const iso = new Date(cutoffMs).toISOString().replace(/[-:.]/g, "");
  return `auth-expiry-${iso}`;
}

export function parseExpiryCliArgs(argv, { env = process.env, now = Date.now } = {}) {
  const args = {
    controlsDbPath: env.LEADERBOARD_CONTROLS_DB_PATH || "/var/lib/leaderboard/controls/controls.sqlite",
    receiptId: null,
    cutoff: null,
    authorized: false,
    skipIfEmpty: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--authorize") {
      args.authorized = true;
    } else if (flag === "--skip-if-empty") {
      args.skipIfEmpty = true;
    } else if (["--controls-db", "--receipt-id", "--cutoff"].includes(flag)) {
      const value = argv[++i];
      if (!value || value.startsWith("--")) fail("invalid_cli_args", `Missing value for ${flag}`);
      if (flag === "--controls-db") args.controlsDbPath = value;
      else if (flag === "--receipt-id") {
        if (!RECEIPT_ID_RE.test(value)) fail("invalid_receipt_id", "--receipt-id must match [a-zA-Z0-9_-]{1,128}");
        args.receiptId = value;
      } else if (flag === "--cutoff") {
        if (!/^\d+$/.test(value)) fail("invalid_cutoff", "--cutoff must be an integer epoch millisecond timestamp");
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < 0) fail("invalid_cutoff", "--cutoff out of safe range");
        args.cutoff = parsed;
      }
    } else {
      fail("invalid_cli_args", `Unknown flag: ${flag}`);
    }
  }
  const currentTime = now();
  if (!Number.isSafeInteger(currentTime) || currentTime < 0) {
    fail("invalid_clock", "Invalid current clock timestamp");
  }
  const effectiveCutoff = args.cutoff ?? currentTime;
  if (effectiveCutoff > currentTime) {
    fail("future_cutoff_forbidden", "Cutoff timestamp cannot be in the future");
  }
  const effectiveReceiptId = args.receiptId ?? buildScheduledReceiptId(effectiveCutoff);
  return {
    controlsDbPath: args.controlsDbPath,
    receiptId: effectiveReceiptId,
    cutoff: effectiveCutoff,
    authorized: args.authorized,
    skipIfEmpty: args.skipIfEmpty,
  };
}

function hasExpiredAuthRecords(state, cutoff) {
  for (const map of [state.sessions ?? {}, state.oauth ?? {}]) {
    for (const value of Object.values(map)) {
      if (Number.isSafeInteger(value?.expires) && value.expires >= 0 && value.expires <= cutoff) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Validates private SQLite permissions, opens ControlStore, executes `expireControlsAuthentication`
 * with explicit fail-closed authorization, and always closes the DB handle cleanly.
 */
export async function runControlsExpiryJob({
  controlsDbPath,
  receiptId,
  cutoff,
  authorized = false,
  skipIfEmpty = false,
  authorize = null,
  now = Date.now,
  getuid = typeof process.getuid === "function" ? () => process.getuid() : null,
}) {
  if (typeof controlsDbPath !== "string" || !isAbsolute(controlsDbPath)) {
    fail("invalid_controls_db_path", "controlsDbPath must be an absolute path");
  }
  if (!RECEIPT_ID_RE.test(receiptId ?? "")) {
    fail("invalid_receipt_id", "receiptId must match [a-zA-Z0-9_-]{1,128}");
  }
  if (!Number.isSafeInteger(cutoff) || cutoff < 0) {
    fail("invalid_cutoff", "cutoff must be a non-negative integer timestamp");
  }
  assertPrivateDirectoryMode(dirname(controlsDbPath), "controls directory");
  assertPrivateFileMode(controlsDbPath, 0o600, "LEADERBOARD_CONTROLS_DB_PATH");
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    assertPrivateFileMode(`${controlsDbPath}${suffix}`, 0o600, `LEADERBOARD_CONTROLS_DB_PATH${suffix}`, {
      allowMissing: true,
    });
  }
  // A 0600 file owned by another uid passes the mode check but cannot be written, and the
  // expiry would then report success. Require that this process owns the database files.
  if (process.platform !== "win32" && typeof getuid === "function") {
    const uid = getuid();
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      let owner;
      try {
        owner = statSync(`${controlsDbPath}${suffix}`).uid;
      } catch (error) {
        if (suffix && error?.code === "ENOENT") continue;
        throw error;
      }
      if (owner !== uid) {
        fail(
          "controls_db_not_owned",
          `LEADERBOARD_CONTROLS_DB_PATH${suffix} is owned by uid ${owner}, not by this process (uid ${uid})`,
        );
      }
    }
  }

  const store = new ControlStore(controlsDbPath);
  try {
    const authFn =
      typeof authorize === "function"
        ? authorize
        : async (request) =>
            authorized === true &&
            request?.operation === "expire_authentication" &&
            request?.receiptId === receiptId &&
            request?.cutoff === cutoff;

    if (skipIfEmpty) {
      const approved = await authFn({ operation: "expire_authentication", receiptId, cutoff });
      if (approved !== true) {
        throw new Error("authentication_expiry_not_authorized");
      }
      const state = store.read();
      const hasExistingReceipt = Object.hasOwn(state.authenticationExpiryReceipts ?? {}, receiptId);
      if (!hasExistingReceipt && !hasExpiredAuthRecords(state, cutoff)) {
        return {
          schemaVersion: "authentication-expiry/v1",
          skipped: true,
          reason: "no_expired_records",
          receiptId,
          cutoff,
          sessions: 0,
          oauth: 0,
        };
      }
    }

    const receipt = await expireControlsAuthentication(store, {
      receiptId,
      cutoff,
      authorize: authFn,
      now,
    });
    return receipt;
  } finally {
    store.close();
  }
}

async function main(argv = process.argv.slice(2)) {
  // Ensure any transient SQLite rollback journal created outside systemd inherits 0600 permissions.
  process.umask(0o077);
  const args = parseExpiryCliArgs(argv);
  if (!args.authorized) {
    fail("authorization_required", "Pass --authorize to execute scheduled authentication expiry");
  }
  const receipt = await runControlsExpiryJob(args);
  console.info(JSON.stringify(receipt));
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
    const safeCode =
      error instanceof ControlsExpiryCliError
        ? error.code
        : error instanceof Error &&
            /^(invalid_authentication_expiry_request|authentication_expiry_not_authorized|authentication_expiry_receipt_conflict|authentication_expiry_receipt_budget_exceeded)$/.test(
              error.message,
            )
          ? error.message
          : "controls_expiry_failed";
    console.error(`run-controls-expiry: ${safeCode}`);
    process.exitCode = 1;
  });
}
