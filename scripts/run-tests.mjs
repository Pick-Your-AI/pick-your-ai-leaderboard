import { spawn } from "node:child_process";
import { availableParallelism, constants } from "node:os";
import { parseArgs } from "node:util";

const patterns = [
  "packages/{contracts,github,metrics,ingestion}/test/**/*.test.{js,mjs,ts}",
  "apps/*/test/**/*.test.{js,mjs,ts}",
  "infra/{db,recovery,observability,retention}/test/**/*.test.mjs",
  "tests/*.test.mjs",
];

function concurrency() {
  const { values } = parseArgs({ options: { "test-concurrency": { type: "string", multiple: true } } });
  const limits = values["test-concurrency"] ?? [];
  const configured = process.env.TEST_CONCURRENCY;
  if (limits.length > 1 || (limits.length && configured !== undefined && limits[0] !== configured)) {
    throw new Error("Conflicting test concurrency settings");
  }
  const limit = limits[0] ?? configured;
  if (limit === undefined) return Math.min(2, Math.max(1, availableParallelism() - 1));
  // The Node test runner validates concurrency as a nonzero uint32.
  if (!/^[1-9]\d*$/.test(limit) || Number(limit) > 4_294_967_295) {
    throw new Error("Expected an integer from 1 to 4294967295");
  }
  return Number(limit);
}

let limit;
try {
  limit = concurrency();
} catch (error) {
  console.error(error.message);
  console.error("Use npm test -- --test-concurrency=N or set TEST_CONCURRENCY to a positive integer.");
  process.exit(2);
}

// npm appends forwarded arguments to the script. Node stops parsing options
// at the first file pattern, so pass the validated limit before every glob.
const child = spawn(process.execPath, ["--test", `--test-concurrency=${limit}`, ...patterns], { stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => child.kill(signal));
child.once("exit", (code, signal) => {
  process.exitCode = code ?? 128 + constants.signals[signal];
});
