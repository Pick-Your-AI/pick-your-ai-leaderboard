import { createCipheriv, createDecipheriv, createHash, createSecretKey, randomBytes } from "node:crypto";
import { open, link, lstat, unlink, readdir } from "node:fs/promises";
import { dirname, join, basename, resolve } from "node:path";

const format = "leaderboard-backup/v1";
const maxBytes = 64 * 1024 * 1024;
const gcmIvBytes = 12;
const gcmAuthTagBytes = 16;
const canonicalBase64Pattern = /^[A-Za-z0-9+/]*={0,2}$/;
const digest = (data) => createHash("sha256").update(data).digest("hex");
function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function decodeCanonicalBase64(value, label, { exactBytes, maxLength, allowEmpty = true } = {}) {
  if (typeof value !== "string") throw new Error(`Invalid backup ${label}`);
  if (maxLength !== undefined && value.length > maxLength) throw new Error("Backup exceeds restore bound");
  if (!allowEmpty && value.length === 0) throw new Error(`Invalid backup ${label}`);
  if (exactBytes !== undefined && value.length !== Math.ceil(exactBytes / 3) * 4) {
    throw new Error(`Invalid backup ${label}`);
  }
  if (value.length % 4 !== 0 || !canonicalBase64Pattern.test(value)) {
    throw new Error(`Invalid backup ${label}`);
  }
  const decoded = Buffer.from(value, "base64");
  if (exactBytes !== undefined && decoded.length !== exactBytes) {
    throw new Error(`Invalid backup ${label}`);
  }
  if (decoded.toString("base64") !== value) {
    throw new Error(`Invalid backup ${label}`);
  }
  return decoded;
}
function canonical(value) {
  const normalize = (item) =>
    Array.isArray(item)
      ? item.map(normalize)
      : item && typeof item === "object"
        ? Object.fromEntries(
            Object.keys(item)
              .sort()
              .map((key) => [key, normalize(item[key])]),
          )
        : item;
  return JSON.stringify(normalize(JSON.parse(JSON.stringify(value))));
}
function validateKey(key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error("Backup key must be exactly 32 bytes");
}
function validateRequiredState({ configuration, policyVersions, watermarks }) {
  if (!configuration || typeof configuration !== "object" || !Array.isArray(policyVersions) || !policyVersions.length) {
    throw new Error("Configuration and required policy versions must accompany a backup");
  }
  if (!watermarks || typeof watermarks !== "object" || Array.isArray(watermarks))
    throw new Error("Source watermarks are required");
}
function timestamp(value) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw new Error("Invalid backup timestamp");
  return new Date(value).toISOString();
}

/** Secrets and raw SQL exist only inside the authenticated encrypted payload. */
export function encryptBackup({
  databaseDump,
  configuration,
  policyVersions,
  watermarks,
  key,
  createdAt,
  expiresAt,
  sourceCutoff,
}) {
  validateKey(key);
  createdAt = timestamp(createdAt);
  expiresAt = timestamp(expiresAt);
  sourceCutoff = timestamp(sourceCutoff);
  if (Date.parse(expiresAt) <= Date.parse(createdAt) || Date.parse(sourceCutoff) > Date.parse(createdAt)) {
    throw new Error("Invalid retention or source cutoff");
  }
  if (!Buffer.isBuffer(databaseDump) || databaseDump.length === 0 || databaseDump.length > maxBytes) {
    throw new Error("Database dump must be nonempty and within the 64 MiB backup bound");
  }
  validateRequiredState({ configuration, policyVersions, watermarks });
  // Capture the selected key before caller serializers can change its backing bytes.
  const capturedKey = createSecretKey(key);
  // An unpooled allocation also isolates the snapshot from the caller's backing ArrayBuffer.
  const capturedDump = Buffer.alloc(databaseDump.length);
  capturedDump.set(databaseDump);
  const payload = Buffer.from(
    JSON.stringify({ databaseDump: capturedDump.toString("base64"), configuration, policyVersions, watermarks }),
  );
  if (payload.length > maxBytes * 2) throw new Error("Backup payload exceeds serialization bound");
  // Validate the actual serialized state without invoking caller serializers again.
  validateRequiredState(JSON.parse(payload.toString("utf8")));
  const metadata = {
    format,
    createdAt,
    expiresAt,
    sourceCutoff,
    dumpSha256: digest(capturedDump),
    payloadSha256: digest(payload),
  };
  const iv = randomBytes(gcmIvBytes);
  const cipher = createCipheriv("aes-256-gcm", capturedKey, iv, { authTagLength: gcmAuthTagBytes });
  cipher.setAAD(Buffer.from(JSON.stringify(metadata)));
  const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
  return {
    ...metadata,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

/** Authenticate before any restore mutation; expiry and expected revisions fail closed. */
export function decryptBackup(envelope, { key, now, expectedDumpSha256, allowExpired = false } = {}) {
  validateKey(key);
  // Capture the selected key before reading properties from an untrusted envelope.
  const capturedKey = createSecretKey(key);
  now = timestamp(now);
  if (!isPlainObject(envelope)) throw new Error("Backup envelope must be a plain object");
  const { iv, tag, ciphertext, ...metadata } = envelope;
  if (metadata.format !== format) throw new Error("Unsupported backup format");
  if (Object.values(metadata).some((value) => typeof value !== "string")) {
    throw new Error("Invalid backup metadata");
  }
  const expiresAt = timestamp(metadata.expiresAt);
  const createdAt = timestamp(metadata.createdAt);
  timestamp(metadata.sourceCutoff);
  if (!allowExpired && Date.parse(now) >= Date.parse(expiresAt)) throw new Error("Backup has expired");
  if (Date.parse(createdAt) > Date.parse(now)) throw new Error("Backup is from the future");
  const ivBytes = decodeCanonicalBase64(iv, "IV", { exactBytes: gcmIvBytes });
  const tagBytes = decodeCanonicalBase64(tag, "auth tag", { exactBytes: gcmAuthTagBytes });
  const ciphertextBytes = decodeCanonicalBase64(ciphertext, "ciphertext", {
    maxLength: maxBytes * 3,
    allowEmpty: false,
  });
  const decipher = createDecipheriv("aes-256-gcm", capturedKey, ivBytes, { authTagLength: gcmAuthTagBytes });
  decipher.setAAD(Buffer.from(JSON.stringify(metadata)));
  decipher.setAuthTag(tagBytes);
  const payload = Buffer.concat([decipher.update(ciphertextBytes), decipher.final()]);
  if (digest(payload) !== metadata.payloadSha256) throw new Error("Backup payload digest mismatch");
  const parsed = JSON.parse(payload.toString("utf8"));
  if (!isPlainObject(parsed)) throw new Error("Invalid backup payload");
  validateRequiredState(parsed);
  const databaseDump = decodeCanonicalBase64(parsed.databaseDump, "database dump", { allowEmpty: false });
  if (
    digest(databaseDump) !== metadata.dumpSha256 ||
    (expectedDumpSha256 !== undefined && expectedDumpSha256 !== metadata.dumpSha256)
  ) {
    throw new Error("Database revision digest mismatch");
  }
  return { ...parsed, databaseDump, metadata };
}

export async function writeBackup(path, envelope) {
  // Capture once before yielding: the receipt must describe the exact bytes written,
  // including envelopes with custom JSON serialization.
  const serialized = JSON.stringify(envelope);
  const { dumpSha256, createdAt, expiresAt } = JSON.parse(serialized);
  const temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(serialized);
      await file.sync();
    } finally {
      await file.close();
    }
    // A backup never overwrites an existing recovery point.
    await link(temporary, path);
    if (process.platform !== "win32") {
      const directory = await open(dirname(resolve(path)), "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    }
  } finally {
    await unlink(temporary).catch(() => {});
  }
  return {
    format: "backup-write-receipt/v1",
    file: basename(path),
    dumpSha256,
    createdAt,
    expiresAt,
  };
}

async function readBackupFile(path, operation, consume) {
  const file = await open(path, "r");
  try {
    const identity = await file.stat({ bigint: true });
    const limit = maxBytes * 3;
    const exceedsBound = () => new Error(`Backup file exceeds ${operation} bound`);
    if (identity.size > BigInt(limit)) throw exceedsBound();
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const chunks = [];
    let total = 0;
    while (true) {
      // Read at most one byte past the limit, including when the file grows
      // after stat. Decode only after the opened descriptor reaches EOF.
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, limit - total + 1), null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > limit) throw exceedsBound();
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    const assertUnchanged = async () => {
      const current = await lstat(path, { bigint: true });
      if (
        !current.isFile() ||
        ["dev", "ino", "size", "mtimeNs", "ctimeNs"].some((field) => current[field] !== identity[field])
      ) {
        throw new Error("Backup changed during expiry");
      }
    };
    return await consume(Buffer.concat(chunks, total).toString("utf8"), assertUnchanged);
  } finally {
    await file.close();
  }
}

export async function readBackup(path, options) {
  return readBackupFile(path, "restore", (text) => decryptBackup(JSON.parse(text), options));
}

/** Only this directory's regular .lbbackup files are eligible; symlinks are skipped. */
export async function expireBackups(directory, { now, key }) {
  validateKey(key);
  const expired = [];
  const cutoff = Date.parse(timestamp(now));
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".lbbackup")) continue;
    const path = join(resolve(directory), entry.name);
    const receipt = await readBackupFile(path, "expiry", async (text, assertUnchanged) => {
      const envelope = JSON.parse(text);
      if (envelope.format !== format) return;
      decryptBackup(envelope, { key, now, allowExpired: true });
      if (Date.parse(timestamp(envelope.expiresAt)) <= cutoff) {
        await assertUnchanged();
        await unlink(path);
        return { file: entry.name, dumpSha256: envelope.dumpSha256 };
      }
    });
    if (receipt) expired.push(receipt);
  }
  return { format: "backup-expiry-receipt/v1", at: new Date(cutoff).toISOString(), expired };
}

/** Restore executor must target an isolated empty DB. Verify state before returning success. */
export async function restoreBackup({
  envelope,
  key,
  now,
  expectedDumpSha256,
  assertEmptyTarget,
  restoreDatabase,
  inspectRestoredState,
  expectedState,
  reapplySuppressions,
  observedSourceCutoff,
}) {
  const started = performance.now();
  for (const callback of [assertEmptyTarget, restoreDatabase, inspectRestoredState, reapplySuppressions]) {
    if (typeof callback !== "function") throw new Error("All isolated restore and suppression callbacks are required");
  }
  if (!expectedState || typeof expectedState !== "object") throw new Error("Expected restored state is required");
  // Authenticate the selected backup before caller state serializers can change its envelope or key.
  const decoded = decryptBackup(envelope, { key, now, expectedDumpSha256 });
  // Keep authenticated plaintext outside caller-accessible pooled backing memory.
  const selectedDump = Buffer.alloc(decoded.databaseDump.length);
  selectedDump.set(decoded.databaseDump);
  // Validate the comparison target before any database mutation.
  const expectedCanonical = canonical(expectedState);
  const observed = Date.parse(timestamp(observedSourceCutoff));
  const cutoff = Date.parse(decoded.metadata.sourceCutoff);
  if (observed > Date.parse(now)) throw new Error("Observed source cutoff is from the future");
  if (observed < cutoff) throw new Error("Observed source cutoff precedes backup cutoff");
  await assertEmptyTarget();
  await restoreDatabase(selectedDump);
  // Current deletion/opt-out tombstones must be applied before any restored data is public.
  await reapplySuppressions();
  // Verify and identify the same serialization of the inspected restore state.
  const restoredCanonical = canonical(await inspectRestoredState());
  if (restoredCanonical !== expectedCanonical)
    throw new Error("Restored state does not match the expected snapshot/correction state");
  return {
    format: "restore-drill-receipt/v1",
    restoredDumpSha256: decoded.metadata.dumpSha256,
    recoveryMilliseconds: Math.ceil(performance.now() - started),
    sourceGapMilliseconds: observed - cutoff,
    restoredSnapshotLoss: 0,
    postBackupDataLoss: null,
    restoredStateSha256: digest(restoredCanonical),
    sourceReconciliationRequired: true,
    watermarksSha256: digest(JSON.stringify(decoded.watermarks)),
  };
}
