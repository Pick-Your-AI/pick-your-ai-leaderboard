#!/usr/bin/env node
/**
 * Production PostgreSQL 17 migration runner (separate from local-only infra/db/connection.mjs).
 *
 * Security & operational invariants:
 *   - Requires DATABASE_URL with sslmode=verify-full and a readable non-symlink CA certificate
 *     (sslrootcert query parameter or PGSSLROOTCERT environment variable).
 *   - Requires explicit `--apply` to mutate; default mode prints pending/applied status only.
 *   - Acquires a PostgreSQL transaction advisory lock and verifies immutable SHA-256 checksums
 *     in `leaderboard_ingestion.production_schema_migrations`.
 *   - Applies packages/ingestion/sql/ migrations 001 through 008 (005 collection retirement and
 *     006 delivery payload expiry are orthogonal and verified compatible), invokes
 *     migratePipeline(db), and optionally applies migrateDiscussionFeedback(db) and
 *     migratePipelineDerivedRetirement(db) when enabled.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  migrateDiscussionFeedback,
  migratePipeline,
  migratePipelineDerivedRetirement,
} from "../../apps/pipeline/src/index.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const DEFAULT_INGESTION_SQL_DIR = join(REPO_ROOT, "packages/ingestion/sql");
const DERIVED_RETIREMENT_SQL_PATH = join(REPO_ROOT, "apps/pipeline/sql/001_derived_retirement.up.sql");
const ADVISORY_LOCK_KEY = "pickyour-leaderboard-production-migrations/v1";
const LEDGER_TABLE = "leaderboard_ingestion.production_schema_migrations";
const DERIVED_RETIREMENT_LEDGER_NAME = "pipeline:001_derived_retirement.up.sql";
const PLACEHOLDER_RE = /REPLACE_FROM_SECRET_MANAGER|REPLACE_WITH_|CHANGE_ME/i;

export const INGESTION_MIGRATION_ORDER = Object.freeze([
  "001_ingestion.up.sql",
  "002_snapshots.up.sql",
  "003_collection.up.sql",
  "004_outbox_dispatch.up.sql",
  "005_collection_retirement.up.sql",
  "006_delivery_payload_expiry.up.sql",
  "007_operator_replay_results.up.sql",
  "008_dispatch_publication_scope_capacity.up.sql",
]);

function sha256(content) {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function readRegularCaCertificate(caPath) {
  if (typeof caPath !== "string" || !caPath.trim() || !isAbsolute(caPath)) {
    throw new Error(
      "Production PostgreSQL TLS requires an absolute CA certificate path (sslrootcert or PGSSLROOTCERT)",
    );
  }
  let st;
  try {
    st = lstatSync(caPath);
  } catch {
    throw new Error("PostgreSQL CA certificate file is missing or unreadable");
  }
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error("PostgreSQL CA certificate must be a regular non-symlink file");
  }
  const ca = readFileSync(caPath, "utf8");
  if (!ca.includes("BEGIN CERTIFICATE")) {
    throw new Error("PostgreSQL CA certificate file does not contain a PEM certificate");
  }
  return ca;
}

/**
 * Validates DATABASE_URL strictly for production/staging Managed PostgreSQL 17.
 * Never logs or returns raw credentials in error messages.
 */
export function validateProductionDatabaseUrl(rawUrl, env = process.env) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error("DATABASE_URL is required");
  }
  if (PLACEHOLDER_RE.test(rawUrl)) {
    throw new Error("DATABASE_URL contains an unreplaced placeholder value");
  }
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("DATABASE_URL must be a valid PostgreSQL connection URI");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error("DATABASE_URL must use postgres:// or postgresql://");
  }
  if (!url.hostname || !url.pathname || url.pathname === "/") {
    throw new Error("DATABASE_URL must specify both host and database name");
  }
  if (url.searchParams.has("host")) {
    throw new Error("DATABASE_URL must not include query-string host overrides");
  }
  if (
    [url.username, url.password, url.pathname].some((part) => /%00/.test(part)) ||
    [...url.searchParams].some(([k, v]) => k.includes("\0") || v.includes("\0"))
  ) {
    throw new Error("DATABASE_URL must not contain NUL characters");
  }
  const sslMode = url.searchParams.get("sslmode");
  if (sslMode !== "verify-full") {
    throw new Error("Production DATABASE_URL must enforce sslmode=verify-full");
  }
  const caPath = url.searchParams.get("sslrootcert") || env.PGSSLROOTCERT || "";
  const ca = readRegularCaCertificate(caPath);
  // Strip sslrootcert/sslmode before passing explicit TLS object so node-postgres cannot downgrade SSL.
  const sanitized = new URL(url.href);
  sanitized.searchParams.delete("sslmode");
  sanitized.searchParams.delete("sslrootcert");
  return {
    connectionString: sanitized.href,
    caPath,
    ssl: {
      rejectUnauthorized: true,
      ca,
    },
    host: url.hostname,
    database: url.pathname.slice(1),
  };
}

export function parseMigrationCliArgs(argv) {
  let apply = false;
  let enableDiscussionFeedback = false;
  let enableDerivedRetirement = false;
  let skipCollectionRetirement = false;
  for (const arg of argv) {
    if (arg === "--apply") apply = true;
    else if (arg === "--enable-discussion-feedback") enableDiscussionFeedback = true;
    else if (arg === "--enable-derived-retirement") enableDerivedRetirement = true;
    else if (arg === "--skip-collection-retirement") skipCollectionRetirement = true;
    else throw new Error(`Unknown flag: ${arg}`);
  }
  if (skipCollectionRetirement && enableDerivedRetirement) {
    throw new Error("--enable-derived-retirement requires 005_collection_retirement.up.sql");
  }
  return {
    apply,
    enableDiscussionFeedback,
    enableDerivedRetirement,
    includeCollectionRetirement: !skipCollectionRetirement,
  };
}

async function execMigrationSql(tx, sql) {
  // PGlite requires exec() for multi-statement SQL; node-postgres Client supports multi-statement query().
  if (typeof tx.exec === "function") {
    await tx.exec(sql);
  } else {
    await tx.query(sql);
  }
}

async function ensureLedger(tx) {
  await tx.query("CREATE SCHEMA IF NOT EXISTS leaderboard_ingestion");
  await tx.query(`CREATE TABLE IF NOT EXISTS ${LEDGER_TABLE} (
    name text PRIMARY KEY,
    checksum text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
}

async function readLedgerMap(db) {
  const exists = (await db.query("SELECT to_regclass($1) AS name", [LEDGER_TABLE])).rows[0]?.name;
  if (!exists) return new Map();
  const rows = (await db.query(`SELECT name, checksum FROM ${LEDGER_TABLE} ORDER BY name`)).rows;
  return new Map(rows.map((row) => [row.name, row.checksum]));
}

/**
 * Runs or inspects production PostgreSQL migrations under advisory locks.
 * Accepts any SqlDatabase adapter (`{ query, transaction }`) so both pg.Client and PGlite tests
 * execute the exact same checksum, locking, and ordering logic.
 */
export async function runProductionMigrations({
  db,
  ingestionSqlDir = DEFAULT_INGESTION_SQL_DIR,
  derivedRetirementSqlPath = DERIVED_RETIREMENT_SQL_PATH,
  apply = false,
  includeCollectionRetirement = true,
  enableDiscussionFeedback = false,
  enableDerivedRetirement = false,
  log = (msg) => console.info(msg),
}) {
  if (!db || typeof db.query !== "function" || typeof db.transaction !== "function") {
    throw new Error("Database adapter with query() and transaction() is required");
  }
  if (enableDerivedRetirement && !includeCollectionRetirement) {
    throw new Error("Derived retirement migration requires 005_collection_retirement.up.sql");
  }

  const selectedFiles = INGESTION_MIGRATION_ORDER.filter(
    (name) => includeCollectionRetirement || name !== "005_collection_retirement.up.sql",
  );

  const planned = [];
  for (const name of selectedFiles) {
    const sql = await readFile(join(ingestionSqlDir, name), "utf8");
    planned.push({ name, sql, checksum: sha256(sql) });
  }

  let derivedRetirementChecksum = null;
  if (enableDerivedRetirement) {
    const sql = await readFile(derivedRetirementSqlPath, "utf8");
    derivedRetirementChecksum = sha256(sql);
  }

  if (!apply) {
    const appliedMap = await readLedgerMap(db);
    const pending = [];
    for (const item of planned) {
      const existing = appliedMap.get(item.name);
      if (existing && existing !== item.checksum) {
        throw new Error(`Applied migration checksum mismatch: ${item.name}`);
      }
      if (!existing) pending.push(item.name);
    }
    if (enableDerivedRetirement) {
      const existingDerived = appliedMap.get(DERIVED_RETIREMENT_LEDGER_NAME);
      if (existingDerived && existingDerived !== derivedRetirementChecksum) {
        throw new Error(`Applied migration checksum mismatch: ${DERIVED_RETIREMENT_LEDGER_NAME}`);
      }
      if (!existingDerived) pending.push(DERIVED_RETIREMENT_LEDGER_NAME);
    }
    log(`Dry-run only (pass --apply to execute): ${pending.length} pending SQL migration(s).`);
    return {
      applied: [],
      skipped: planned.map((p) => p.name).filter((name) => appliedMap.has(name)),
      pending,
      pipelineMigrated: false,
      discussionFeedbackMigrated: false,
      derivedRetirementMigrated: false,
    };
  }

  const applied = [];
  const skipped = [];

  for (const item of planned) {
    const outcome = await db.transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [ADVISORY_LOCK_KEY]);
      await ensureLedger(tx);
      const existing = (await tx.query(`SELECT checksum FROM ${LEDGER_TABLE} WHERE name = $1`, [item.name])).rows[0];
      if (existing) {
        if (existing.checksum !== item.checksum) {
          throw new Error(`Applied migration checksum mismatch: ${item.name}`);
        }
        return "skipped";
      }
      await execMigrationSql(tx, item.sql);
      await tx.query(`INSERT INTO ${LEDGER_TABLE} (name, checksum) VALUES ($1, $2)`, [item.name, item.checksum]);
      return "applied";
    });
    if (outcome === "applied") {
      applied.push(item.name);
      log(`Applied ${item.name}`);
    } else {
      skipped.push(item.name);
    }
  }

  // Pipeline core migrations (versioned scope-storage + issue transfers + decision history + scan continuation)
  // serialize internally via pg_advisory_xact_lock and verify their own migration fingerprints.
  await migratePipeline(db);
  log("Verified/applied migratePipeline(db)");

  let discussionFeedbackMigrated = false;
  if (enableDiscussionFeedback) {
    await migrateDiscussionFeedback(db);
    discussionFeedbackMigrated = true;
    log("Verified/applied migrateDiscussionFeedback(db)");
  }

  let derivedRetirementMigrated = false;
  if (enableDerivedRetirement) {
    const existing = await db.transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [ADVISORY_LOCK_KEY]);
      await ensureLedger(tx);
      const row = (
        await tx.query(`SELECT checksum FROM ${LEDGER_TABLE} WHERE name = $1`, [DERIVED_RETIREMENT_LEDGER_NAME])
      ).rows[0];
      if (row) {
        if (row.checksum !== derivedRetirementChecksum) {
          throw new Error(`Applied migration checksum mismatch: ${DERIVED_RETIREMENT_LEDGER_NAME}`);
        }
        return "skipped";
      }
      return "pending";
    });
    if (existing === "pending") {
      await migratePipelineDerivedRetirement(db);
      await db.transaction(async (tx) => {
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [ADVISORY_LOCK_KEY]);
        await tx.query(`INSERT INTO ${LEDGER_TABLE} (name, checksum) VALUES ($1, $2)`, [
          DERIVED_RETIREMENT_LEDGER_NAME,
          derivedRetirementChecksum,
        ]);
      });
      applied.push(DERIVED_RETIREMENT_LEDGER_NAME);
      derivedRetirementMigrated = true;
      log("Applied migratePipelineDerivedRetirement(db)");
    } else {
      skipped.push(DERIVED_RETIREMENT_LEDGER_NAME);
      derivedRetirementMigrated = true;
    }
  }

  return {
    applied,
    skipped,
    pending: [],
    pipelineMigrated: true,
    discussionFeedbackMigrated,
    derivedRetirementMigrated,
  };
}

function createPgClientAdapter(client) {
  return {
    query: (sql, params) => (params === undefined ? client.query(sql) : client.query(sql, params)),
    async transaction(work) {
      await client.query("BEGIN");
      try {
        const result = await work({
          query: (sql, params) => (params === undefined ? client.query(sql) : client.query(sql, params)),
        });
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    },
  };
}

async function main(argv = process.argv.slice(2)) {
  const cli = parseMigrationCliArgs(argv);
  const dbConfig = validateProductionDatabaseUrl(process.env.DATABASE_URL, process.env);
  const client = new pg.Client({
    connectionString: dbConfig.connectionString,
    ssl: dbConfig.ssl,
    connectionTimeoutMillis: 10_000,
    query_timeout: 60_000,
    statement_timeout: 60_000,
    lock_timeout: 15_000,
  });
  await client.connect();
  try {
    await runProductionMigrations({
      db: createPgClientAdapter(client),
      apply: cli.apply,
      includeCollectionRetirement: cli.includeCollectionRetirement,
      enableDiscussionFeedback: cli.enableDiscussionFeedback,
      enableDerivedRetirement: cli.enableDerivedRetirement,
    });
  } finally {
    await client.end();
  }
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
    // Emit fixed/safe messages only; never dump connection strings or credentials.
    const message =
      error instanceof Error &&
      /^(DATABASE_URL|Production|PostgreSQL CA|Unknown flag|--enable-|Applied migration|Derived retirement)/.test(
        error.message,
      )
        ? error.message
        : "Production migration failed; verify DATABASE_URL (sslmode=verify-full), CA bundle, and database privileges.";
    console.error(`migrate-production: ${message}`);
    process.exitCode = 1;
  });
}
