import { spawnSync } from "node:child_process";
import { globSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const TEST_GLOBS = [
  "packages/contracts/test/**/*.test.js",
  "packages/contracts/test/**/*.test.mjs",
  "packages/contracts/test/**/*.test.ts",
  "packages/github/test/**/*.test.js",
  "packages/github/test/**/*.test.mjs",
  "packages/github/test/**/*.test.ts",
  "packages/metrics/test/**/*.test.js",
  "packages/metrics/test/**/*.test.mjs",
  "packages/metrics/test/**/*.test.ts",
  "packages/ingestion/test/**/*.test.js",
  "packages/ingestion/test/**/*.test.mjs",
  "packages/ingestion/test/**/*.test.ts",
  "apps/*/test/**/*.test.js",
  "apps/*/test/**/*.test.mjs",
  "apps/*/test/**/*.test.ts",
  "infra/db/test/**/*.test.mjs",
  "infra/recovery/test/**/*.test.mjs",
  "infra/observability/test/**/*.test.mjs",
  "infra/retention/test/**/*.test.mjs",
];

function parseArgs(argv) {
  let shard;
  let total;
  let dryRun = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--shard") {
      shard = Number.parseInt(argv[index + 1] ?? "", 10);
      index += 1;
    } else if (arg === "--total") {
      total = Number.parseInt(argv[index + 1] ?? "", 10);
      index += 1;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!Number.isInteger(total) || total < 1) {
    throw new Error("--total must be a positive integer");
  }
  if (!Number.isInteger(shard) || shard < 1 || shard > total) {
    throw new Error(`--shard must be an integer between 1 and ${total}`);
  }

  return { shard, total, dryRun };
}

const HEAVY_POSTGRES_TESTS = [
  "apps/pipeline/test/scan-storage-migration.test.mjs",
  "apps/pipeline/test/scope-retirement-compatibility.test.mjs",
  "apps/pipeline/test/scope-storage.test.mjs",
];

function collectTestFiles() {
  const discovered = new Set();
  for (const pattern of TEST_GLOBS) {
    for (const match of globSync(pattern, { cwd: root })) {
      discovered.add(match.replaceAll("\\", "/"));
    }
  }
  const heavySet = new Set(HEAVY_POSTGRES_TESTS.filter((file) => discovered.has(file)));
  const heavy = [...heavySet].sort();
  const rest = [...discovered].filter((file) => !heavySet.has(file)).sort();
  return [...heavy, ...rest];
}

const { shard, total, dryRun } = parseArgs(process.argv.slice(2));
const allFiles = collectTestFiles();
const selectedFiles = allFiles.filter((_, index) => index % total === shard - 1);

if (selectedFiles.length === 0) {
  throw new Error(`Shard ${shard}/${total} selected 0 test files out of ${allFiles.length}`);
}

if (dryRun) {
  for (const file of selectedFiles) {
    console.log(file);
  }
  process.exit(0);
}

console.log(`Running shard ${shard}/${total}: ${selectedFiles.length} of ${allFiles.length} test files`);
const result = spawnSync(process.execPath, ["--test", ...selectedFiles], {
  cwd: root,
  stdio: "inherit",
});

if (result.error) {
  throw result.error;
}
process.exit(result.status ?? 1);
