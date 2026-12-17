import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  INGESTION_MIGRATION_ORDER,
  parseMigrationCliArgs,
  runProductionMigrations,
  validateProductionDatabaseUrl,
} from "../migrate-production.mjs";
import { localDatabaseUrl } from "../connection.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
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

test("validateProductionDatabaseUrl enforces sslmode=verify-full, CA certificate file, and rejects unsafe URIs", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "prod-migrate-ca-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const caFile = join(dir, "ca.crt");
  await writeFile(caFile, "-----BEGIN CERTIFICATE-----\nMIIB_TEST_CA_PLACEHOLDER\n-----END CERTIFICATE-----\n", "utf8");
  const badCaFile = join(dir, "not-a-cert.txt");
  await writeFile(badCaFile, "plain text", "utf8");
  const symlinkCa = join(dir, "ca-link.crt");
  await symlink(caFile, symlinkCa);

  // Valid verify-full URI with sslrootcert query param
  const valid = validateProductionDatabaseUrl(
    `postgresql://leaderboard_migrator_staging:pass123456@private-db.internal:25060/leaderboard_staging?sslmode=verify-full&sslrootcert=${encodeURIComponent(caFile)}`,
    {},
  );
  assert.equal(valid.ssl.rejectUnauthorized, true);
  assert.ok(valid.ssl.ca.includes("BEGIN CERTIFICATE"));
  assert.equal(valid.database, "leaderboard_staging");
  assert.ok(!valid.connectionString.includes("?"));

  // Valid verify-full URI using PGSSLROOTCERT fallback
  const validEnvCa = validateProductionDatabaseUrl(
    "postgresql://leaderboard_migrator_staging:pass123456@private-db.internal:25060/leaderboard_staging?sslmode=verify-full",
    { PGSSLROOTCERT: caFile },
  );
  assert.equal(validEnvCa.caPath, caFile);
  assert.ok(!validEnvCa.connectionString.includes("?"));

  // Reject missing or weaker sslmode
  for (const sslmode of ["", "disable", "prefer", "require", "verify-ca"]) {
    const query = sslmode ? `?sslmode=${sslmode}&sslrootcert=${encodeURIComponent(caFile)}` : "";
    assert.throws(
      () =>
        validateProductionDatabaseUrl(
          `postgresql://leaderboard_migrator_staging:pass123456@private-db.internal:25060/leaderboard_staging${query}`,
          {},
        ),
      /sslmode=verify-full/,
    );
  }

  // Reject unsupported or duplicate query params that could downgrade node-postgres TLS (e.g. ssl=0, ssl=no-verify, ssl=true)
  for (const extra of ["ssl=0", "ssl=no-verify", "ssl=true", "sslcert=/tmp/client.crt", "statement_timeout=0"]) {
    assert.throws(
      () =>
        validateProductionDatabaseUrl(
          `postgresql://user:pass@private-db.internal:25060/leaderboard_prod?sslmode=verify-full&${extra}&sslrootcert=${encodeURIComponent(caFile)}`,
          {},
        ),
      /unsupported query parameter/,
    );
  }
  assert.throws(
    () =>
      validateProductionDatabaseUrl(
        `postgresql://user:pass@private-db.internal:25060/leaderboard_prod?sslmode=verify-full&sslmode=verify-full&sslrootcert=${encodeURIComponent(caFile)}`,
        {},
      ),
    /sslmode=verify-full/,
  );
  assert.throws(
    () =>
      validateProductionDatabaseUrl(
        `postgresql://user:pass@private-db.internal:25060/leaderboard_prod?sslmode=verify-full&sslrootcert=${encodeURIComponent(caFile)}&sslrootcert=${encodeURIComponent(caFile)}`,
        {},
      ),
    /repeat sslrootcert/,
  );

  // Reject symlink CA, non-PEM CA, query host override, and placeholders
  assert.throws(
    () =>
      validateProductionDatabaseUrl(
        `postgresql://user:pass@private-db.internal:25060/leaderboard_prod?sslmode=verify-full&sslrootcert=${encodeURIComponent(symlinkCa)}`,
        {},
      ),
    /non-symlink/,
  );
  assert.throws(
    () =>
      validateProductionDatabaseUrl(
        `postgresql://user:pass@private-db.internal:25060/leaderboard_prod?sslmode=verify-full&sslrootcert=${encodeURIComponent(badCaFile)}`,
        {},
      ),
    /PEM certificate/,
  );
  assert.throws(
    () =>
      validateProductionDatabaseUrl(
        `postgresql://user:pass@private-db.internal:25060/leaderboard_prod?sslmode=verify-full&host=evil.invalid&sslrootcert=${encodeURIComponent(caFile)}`,
        {},
      ),
    /host overrides/,
  );
  assert.throws(
    () =>
      validateProductionDatabaseUrl(
        `postgresql://user:REPLACE_FROM_SECRET_MANAGER@private-db.internal:25060/leaderboard_prod?sslmode=verify-full&sslrootcert=${encodeURIComponent(caFile)}`,
        {},
      ),
    /placeholder/,
  );
});

test("parseMigrationCliArgs defaults to dry-run and validates flag combinations", () => {
  const dryRun = parseMigrationCliArgs([]);
  assert.equal(dryRun.apply, false);
  assert.equal(dryRun.includeCollectionRetirement, true);

  const fullApply = parseMigrationCliArgs(["--apply", "--enable-discussion-feedback", "--enable-derived-retirement"]);
  assert.equal(fullApply.apply, true);
  assert.equal(fullApply.enableDiscussionFeedback, true);
  assert.equal(fullApply.enableDerivedRetirement, true);

  assert.throws(() => parseMigrationCliArgs(["--unknown"]), /Unknown flag/);
  assert.throws(
    () => parseMigrationCliArgs(["--apply", "--skip-collection-retirement", "--enable-derived-retirement"]),
    /005_collection_retirement/,
  );
});

test("runProductionMigrations applies 001-008 + pipeline + optional modules idempotently and rejects checksum drift", async (t) => {
  const engine = new PGlite();
  t.after(() => engine.close());
  const db = createPgliteAdapter(engine);
  const logs = [];

  // 1. Dry-run reports all pending SQL + pipeline + discussionFeedback + derivedRetirement steps without mutating DB
  const preview = await runProductionMigrations({
    db,
    apply: false,
    enableDiscussionFeedback: true,
    enableDerivedRetirement: true,
    log: (m) => logs.push(m),
  });
  assert.equal(preview.applied.length, 0);
  assert.equal(preview.pending.length, INGESTION_MIGRATION_ORDER.length + 3);
  assert.ok(preview.pending.includes("pipeline:migratePipeline"));
  assert.ok(preview.pending.includes("pipeline:migrateDiscussionFeedback"));
  assert.ok(preview.pending.includes("pipeline:001_derived_retirement.up.sql"));
  assert.equal(preview.pipelineMigrated, false);
  assert.equal(preview.discussionFeedbackMigrated, false);
  assert.equal(preview.derivedRetirementMigrated, false);

  // 2. Full apply (verifies 005 collection retirement and 006 delivery payload expiry coexist cleanly!)
  const first = await runProductionMigrations({
    db,
    apply: true,
    enableDiscussionFeedback: true,
    enableDerivedRetirement: true,
    log: (m) => logs.push(m),
  });
  assert.deepEqual(first.applied.slice(0, INGESTION_MIGRATION_ORDER.length), [...INGESTION_MIGRATION_ORDER]);
  assert.equal(first.pipelineMigrated, true);
  assert.equal(first.discussionFeedbackMigrated, true);
  assert.equal(first.derivedRetirementMigrated, true);

  // 2b. Post-apply dry-run accurately reports 0 pending and all modules migrated
  const postDryRun = await runProductionMigrations({
    db,
    apply: false,
    enableDiscussionFeedback: true,
    enableDerivedRetirement: true,
    log: (m) => logs.push(m),
  });
  assert.deepEqual(postDryRun.pending, []);
  assert.equal(postDryRun.pipelineMigrated, true);
  assert.equal(postDryRun.discussionFeedbackMigrated, true);
  assert.equal(postDryRun.derivedRetirementMigrated, true);

  // Confirm key tables from 001..008, migratePipeline, discussionFeedback, and derivedRetirement exist
  for (const relation of [
    "leaderboard_ingestion.inbox",
    "leaderboard_ingestion.repository_retirements",
    "leaderboard_ingestion.delivery_payload_expiries",
    "leaderboard_ingestion.replay_processing_results",
    "leaderboard_pipeline.snapshots",
    "leaderboard_pipeline.scan_continuations",
    "leaderboard_pipeline.discussion_feedback_heads",
    "leaderboard_pipeline.derived_retirements",
  ]) {
    const reg = (await db.query("SELECT to_regclass($1) AS name", [relation])).rows[0]?.name;
    assert.equal(reg, relation, `Expected relation ${relation} to exist`);
  }

  // 3. Re-running with --apply is 100% idempotent
  const second = await runProductionMigrations({
    db,
    apply: true,
    enableDiscussionFeedback: true,
    enableDerivedRetirement: true,
    log: (m) => logs.push(m),
  });
  assert.deepEqual(second.applied, []);
  assert.equal(second.skipped.length, INGESTION_MIGRATION_ORDER.length + 1);

  // 4. Tampered checksum in ledger fails closed
  await db.query("UPDATE leaderboard_ingestion.production_schema_migrations SET checksum = $1 WHERE name = $2", [
    "0".repeat(64),
    "001_ingestion.up.sql",
  ]);
  await assert.rejects(
    () => runProductionMigrations({ db, apply: true, log: () => {} }),
    /Applied migration checksum mismatch: 001_ingestion\.up\.sql/,
  );
});

test("infra/db/connection.mjs remains strictly local-only and was not weakened", () => {
  const saved = process.env.DATABASE_URL;
  try {
    process.env.DATABASE_URL =
      "postgresql://leaderboard_app:secret@private-db.ondigitalocean.com:25060/leaderboard_production?sslmode=verify-full";
    assert.throws(() => localDatabaseUrl(), /require a local host and a database name ending in _dev or _test/);
  } finally {
    if (saved === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = saved;
  }
});
