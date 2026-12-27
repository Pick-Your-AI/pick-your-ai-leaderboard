import assert from "node:assert/strict";
import test from "node:test";
import { createCipheriv, createHash, createSecretKey, randomBytes } from "node:crypto";
import { mkdtemp, readFile, writeFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { encryptBackup, decryptBackup, writeBackup, expireBackups, restoreBackup } from "../backup.mjs";

const key = randomBytes(32);
const now = "2026-10-17T12:00:00.000Z";
const input = () => ({
  key,
  databaseDump: Buffer.from("CREATE TABLE synthetic(id int); INSERT INTO synthetic VALUES(1);"),
  configuration: { repos: ["synthetic"] },
  policyVersions: ["synthetic-policy/v1"],
  watermarks: { synthetic: "cursor:12" },
  createdAt: now,
  sourceCutoff: "2026-10-17T11:59:00Z",
  expiresAt: "2026-10-18T12:00:00Z",
});

test("authenticated backup round-trips database, configuration, policies and watermarks", () => {
  const source = input();
  const envelope = encryptBackup(source);
  assert.equal(JSON.stringify(envelope).includes("CREATE TABLE"), false);
  assert.equal(JSON.stringify(envelope).includes("cursor:12"), false);
  const decoded = decryptBackup(envelope, { key, now });
  assert.deepEqual(decoded.databaseDump, source.databaseDump);
  assert.deepEqual(decoded.configuration, source.configuration);
  assert.deepEqual(decoded.policyVersions, source.policyVersions);
  assert.deepEqual(decoded.watermarks, source.watermarks);
  assert.notEqual(encryptBackup(source).iv, envelope.iv);
});

test("wrong key, corrupted ciphertext, metadata edits, expiry and revision mismatch fail closed", () => {
  const envelope = encryptBackup(input());
  assert.throws(() => decryptBackup(envelope, { key: randomBytes(32), now }));
  assert.throws(() => decryptBackup({ ...envelope, expiresAt: "2026-10-20T12:00:00Z" }, { key, now }));
  const corrupted = Buffer.from(envelope.ciphertext, "base64");
  corrupted[0] ^= 1;
  assert.throws(() => decryptBackup({ ...envelope, ciphertext: corrupted.toString("base64") }, { key, now }));
  assert.throws(() => decryptBackup(envelope, { key, now: "2026-10-19T12:00:00Z" }), /expired/);
  assert.throws(() => decryptBackup(envelope, { key, now, expectedDumpSha256: "wrong" }), /revision/);
  assert.throws(() => encryptBackup({ ...input(), key: Buffer.alloc(16) }), /32 bytes/);
});

test("atomic backup creation never overwrites recovery points and expiry preserves unrelated files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "leaderboard-backup-test-"));
  try {
    const path = join(dir, "synthetic.lbbackup");
    const envelope = encryptBackup(input());
    await writeBackup(path, envelope);
    await assert.rejects(writeBackup(path, envelope), /EEXIST/);
    await writeFile(join(dir, "unrelated.json"), "{}");
    assert.equal((await readFile(path, "utf8")).includes("CREATE TABLE"), false);
    assert.equal((await expireBackups(dir, { now, key })).expired.length, 0);
    const receipt = await expireBackups(dir, { now: "2026-10-19T12:00:00Z", key });
    assert.equal(receipt.expired.length, 1);
    assert.deepEqual(await readdir(dir), ["unrelated.json"]);
  } finally {
    assert.equal(dirname(resolve(dir)), resolve(tmpdir()));
    assert.match(dir.split(/[\\/]/).at(-1), /^leaderboard-backup-test-/);
    await rm(dir, { recursive: true, force: true });
  }
});

test("restore authenticates before mutation, reapplies suppression before verification, and measures recovery", async () => {
  const operations = [];
  const state = { snapshot: "synthetic-revision-12", corrections: ["synthetic-correction-2"] };
  const args = {
    envelope: encryptBackup(input()),
    key,
    now,
    expectedState: state,
    observedSourceCutoff: now,
    assertEmptyTarget: async () => operations.push("empty"),
    restoreDatabase: async (dump) => {
      assert.deepEqual(dump, input().databaseDump);
      operations.push("restore");
    },
    reapplySuppressions: async () => operations.push("suppress"),
    inspectRestoredState: async () => {
      operations.push("inspect");
      return { corrections: state.corrections, snapshot: state.snapshot };
    },
  };
  const receipt = await restoreBackup(args);
  assert.deepEqual(operations, ["empty", "restore", "suppress", "inspect"]);
  assert.equal(receipt.sourceGapMilliseconds, 60000);
  assert.equal(receipt.postBackupDataLoss, null);
  assert.ok(receipt.recoveryMilliseconds >= 0);
  operations.length = 0;
  await assert.rejects(restoreBackup({ ...args, key: randomBytes(32) }));
  assert.deepEqual(operations, []);
  await assert.rejects(
    restoreBackup({
      ...args,
      assertEmptyTarget: async () => {
        throw Error("not empty");
      },
    }),
    /not empty/,
  );
  assert.deepEqual(operations, []);
  await assert.rejects(restoreBackup({ ...args, expectedState: {} }), /does not match/);
});

test("expiry bypass still validates the observation clock", () => {
  const envelope = encryptBackup(input());
  for (const invalid of [undefined, null, "invalid", ""]) {
    assert.throws(() => decryptBackup(envelope, { key, now: invalid, allowExpired: true }), /timestamp/);
  }
});

test("restore rejects incomplete safeguards and impossible evidence before mutation", async () => {
  const operations = [];
  const args = {
    envelope: encryptBackup(input()),
    key,
    now,
    expectedState: {},
    observedSourceCutoff: now,
    assertEmptyTarget: async () => operations.push("empty"),
    restoreDatabase: async () => operations.push("restore"),
    reapplySuppressions: async () => operations.push("suppress"),
    inspectRestoredState: async () => ({}),
  };
  for (const callback of ["assertEmptyTarget", "restoreDatabase", "reapplySuppressions", "inspectRestoredState"]) {
    await assert.rejects(restoreBackup({ ...args, [callback]: undefined }), /callbacks/);
  }
  await assert.rejects(restoreBackup({ ...args, expectedState: undefined }), /Expected restored state/);
  const circular = {};
  circular.self = circular;
  await assert.rejects(restoreBackup({ ...args, expectedState: circular }));
  await assert.rejects(restoreBackup({ ...args, observedSourceCutoff: "2026-10-17T12:00:01Z" }), /future/);
  await assert.rejects(restoreBackup({ ...args, observedSourceCutoff: "2026-10-17T11:58:00Z" }), /precedes/);
  assert.deepEqual(operations, []);
});

function encryptWithIvLength(source, ivLength) {
  const payload = Buffer.from(
    JSON.stringify({
      databaseDump: source.databaseDump.toString("base64"),
      configuration: source.configuration,
      policyVersions: source.policyVersions,
      watermarks: source.watermarks,
    }),
  );
  const metadata = {
    format: "leaderboard-backup/v1",
    createdAt: new Date(source.createdAt).toISOString(),
    expiresAt: new Date(source.expiresAt).toISOString(),
    sourceCutoff: new Date(source.sourceCutoff).toISOString(),
    dumpSha256: createHash("sha256").update(source.databaseDump).digest("hex"),
    payloadSha256: createHash("sha256").update(payload).digest("hex"),
  };
  const iv = randomBytes(ivLength);
  const cipher = createCipheriv("aes-256-gcm", source.key, iv, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(JSON.stringify(metadata)));
  const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
  return {
    ...metadata,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

function flipUnusedPadBit(encoded) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const padStart = encoded.indexOf("=");
  assert.ok(padStart > 0, "expected padded canonical base64");
  const index = alphabet.indexOf(encoded[padStart - 1]);
  assert.ok(index >= 0);
  return `${encoded.slice(0, padStart - 1)}${alphabet[index ^ 1]}${encoded.slice(padStart)}`;
}

test("decryptBackup rejects truncated, oversized and empty AES-GCM auth tags", () => {
  const source = input();
  const envelope = encryptBackup(source);
  const rawTag = Buffer.from(envelope.tag, "base64");
  assert.equal(rawTag.length, 16);
  assert.equal(Buffer.from(envelope.iv, "base64").length, 12);

  for (const length of [0, 4, 8, 12, 13, 14, 15]) {
    const truncated = rawTag.subarray(0, length).toString("base64");
    assert.throws(() => decryptBackup({ ...envelope, tag: truncated }, { key, now }), /Invalid backup auth tag/);
  }
  for (const extraBytes of [1, 2, 16]) {
    const oversized = Buffer.concat([rawTag, Buffer.alloc(extraBytes, 0x42)]).toString("base64");
    assert.throws(() => decryptBackup({ ...envelope, tag: oversized }, { key, now }), /Invalid backup auth tag/);
  }
  const control = decryptBackup(envelope, { key, now });
  assert.deepEqual(control.databaseDump, source.databaseDump);
});

test("decryptBackup rejects non-canonical base64 in IV, auth tag and ciphertext", () => {
  let source = input();
  let envelope = encryptBackup(source);
  // Ensure ciphertext has trailing base64 padding so unused pad-bit tampering is also covered.
  if (!envelope.ciphertext.endsWith("=")) {
    source = { ...source, databaseDump: Buffer.concat([source.databaseDump, Buffer.from(" ")]) };
    envelope = encryptBackup(source);
  }
  assert.ok(envelope.ciphertext.endsWith("="));

  for (const [field, pattern] of [
    ["iv", /Invalid backup IV/],
    ["tag", /Invalid backup auth tag/],
    ["ciphertext", /Invalid backup ciphertext/],
  ]) {
    const valid = envelope[field];
    const invalidVariants = [
      `${valid}===`,
      ` ${valid}`,
      `${valid}\n`,
      `${valid.slice(0, 4)} ${valid.slice(4)}`,
      `${valid.slice(0, 4)}\t${valid.slice(4)}`,
      `${valid.slice(0, 2)}-_` + valid.slice(4),
      `${valid.slice(0, 2)}!@` + valid.slice(4),
      valid.replace(/=+$/, "") || "A",
      "====",
    ];
    if (valid.endsWith("=")) {
      invalidVariants.push(flipUnusedPadBit(valid));
    }
    for (const candidate of invalidVariants) {
      if (candidate === valid) continue;
      assert.throws(() => decryptBackup({ ...envelope, [field]: candidate }, { key, now }), pattern);
    }
  }
  assert.throws(() => decryptBackup({ ...envelope, ciphertext: "" }, { key, now }), /Invalid backup ciphertext/);
  assert.deepEqual(decryptBackup(envelope, { key, now }).databaseDump, source.databaseDump);
});

test("decryptBackup rejects wrong-length IVs even when GCM authentication matches", () => {
  const source = input();
  const envelope = encryptBackup(source);
  assert.throws(() => decryptBackup({ ...envelope, iv: "" }, { key, now }), /Invalid backup IV/);
  for (const ivLength of [11, 13, 16]) {
    const wrongIvEnvelope = encryptWithIvLength(source, ivLength);
    assert.throws(() => decryptBackup(wrongIvEnvelope, { key, now }), /Invalid backup IV/);
  }
  assert.deepEqual(decryptBackup(envelope, { key, now }).databaseDump, source.databaseDump);
});

test("decryptBackup rejects non-string crypto fields, non-plain envelopes, invalid keys and metadata AAD swaps", () => {
  const source = input();
  const envelope = encryptBackup(source);

  for (const invalidEnvelope of [null, undefined, [], "envelope", 42, true, new Date(), Buffer.from("{}")]) {
    assert.throws(() => decryptBackup(invalidEnvelope, { key, now }), /Backup envelope must be a plain object/);
  }
  const nullProtoEnvelope = Object.assign(Object.create(null), envelope);
  assert.deepEqual(decryptBackup(nullProtoEnvelope, { key, now }).databaseDump, source.databaseDump);

  for (const [field, pattern] of [
    ["iv", /Invalid backup IV/],
    ["tag", /Invalid backup auth tag/],
    ["ciphertext", /Invalid backup ciphertext/],
  ]) {
    for (const invalid of [null, undefined, 123, {}, [], Buffer.alloc(16)]) {
      assert.throws(() => decryptBackup({ ...envelope, [field]: invalid }, { key, now }), pattern);
    }
  }

  for (const invalidKey of [
    undefined,
    null,
    Buffer.alloc(16),
    Buffer.alloc(31),
    Buffer.alloc(33),
    createSecretKey(key),
  ]) {
    assert.throws(() => decryptBackup(envelope, { key: invalidKey, now }), /Backup key must be exactly 32 bytes/);
  }

  // Hostile envelope getters cannot swap the key buffer after validation.
  const wrongKey = randomBytes(32);
  const getterEnvelope = { ...envelope };
  Object.defineProperty(getterEnvelope, "iv", {
    enumerable: true,
    get() {
      key.copy(wrongKey);
      return envelope.iv;
    },
  });
  assert.throws(() => decryptBackup(getterEnvelope, { key: wrongKey, now }));

  // Expired backup cannot bypass expiry via a custom toJSON that swaps AAD metadata back.
  const expiredEnvelope = encryptBackup({
    ...source,
    createdAt: "2026-10-16T12:00:00Z",
    sourceCutoff: "2026-10-16T11:59:00Z",
    expiresAt: "2026-10-17T00:00:00Z",
  });
  const { iv: _iv, tag: _tag, ciphertext: _ct, ...realMetadata } = expiredEnvelope;
  const swapped = {
    ...expiredEnvelope,
    expiresAt: "2099-01-01T00:00:00.000Z",
    toJSON: () => realMetadata,
  };
  assert.throws(() => decryptBackup(swapped, { key, now }), /Invalid backup metadata/);
  assert.throws(
    () => decryptBackup(envelope, { key, now, expectedDumpSha256: "" }),
    /Database revision digest mismatch/,
  );
});

test("restoreBackup rejects a truncated 4-byte auth tag before invoking any callback", async () => {
  const envelope = encryptBackup(input());
  const truncatedTag = Buffer.from(envelope.tag, "base64").subarray(0, 4).toString("base64");
  const operations = [];
  await assert.rejects(
    restoreBackup({
      envelope: { ...envelope, tag: truncatedTag },
      key,
      now,
      expectedState: {},
      observedSourceCutoff: now,
      assertEmptyTarget: async () => operations.push("empty"),
      restoreDatabase: async () => operations.push("restore"),
      reapplySuppressions: async () => operations.push("suppress"),
      inspectRestoredState: async () => {
        operations.push("inspect");
        return {};
      },
    }),
    /Invalid backup auth tag/,
  );
  assert.deepEqual(operations, []);
});
