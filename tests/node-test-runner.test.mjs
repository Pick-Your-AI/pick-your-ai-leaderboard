import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const runner = fileURLToPath(new URL("../scripts/run-tests.mjs", import.meta.url));
const files = [
  "packages/contracts/test/a.test.js",
  "packages/github/test/nested/b.test.mjs",
  "packages/metrics/test/c.test.js",
  "packages/ingestion/test/d.test.mjs",
  "apps/pipeline/test/e.test.mjs",
  "apps/web/test/nested/f.test.ts",
  "infra/db/test/g.test.mjs",
  "infra/recovery/test/h.test.mjs",
  "infra/observability/test/nested/i.test.mjs",
  "infra/retention/test/j.test.mjs",
  "tests/k.test.mjs",
];

function run(t, args, settings = {}, fixtures = files) {
  const cwd = mkdtempSync(join(tmpdir(), "node-test-runner-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  const log = join(cwd, "events");
  writeFileSync(log, "");
  for (const file of fixtures) {
    const path = join(cwd, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      `import { appendFileSync } from "node:fs";
       import { setTimeout } from "node:timers/promises";
       import test from "node:test";
       test("synthetic", async () => {
         const file = ${JSON.stringify(file)};
         const limit = process.execArgv.find(arg => arg.startsWith("--test-concurrency="));
         appendFileSync("events", "+" + file + " " + limit + "\\n");
         await setTimeout(30);
         appendFileSync("events", "-" + file + "\\n");
         if (file === process.env.FAIL_FILE) throw new Error("intentional fixture failure");
       });`,
    );
  }
  const env = { ...process.env };
  // This is a separate test run, outside the parent runner's reporting channel.
  delete env.NODE_TEST_CONTEXT;
  delete env.TEST_CONCURRENCY;
  delete env.FAIL_FILE;
  const result = spawnSync(process.execPath, [runner, ...args], {
    cwd,
    env: { ...env, ...settings },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.ifError(result.error);
  return { ...result, events: readFileSync(log, "utf8").split("\n").filter(Boolean) };
}

function verifyFiles(events, limit) {
  const active = new Set();
  const started = [];
  let peak = 0;
  for (const event of events) {
    const [file, flag] = event.slice(1).split(" ");
    if (event.startsWith("+")) {
      assert.equal(flag, `--test-concurrency=${limit}`);
      started.push(file);
      active.add(file);
      peak = Math.max(peak, active.size);
    } else {
      assert.ok(active.delete(file));
    }
  }
  assert.equal(active.size, 0);
  assert.deepEqual(started.sort(), [...files].sort());
  assert.ok(peak <= limit, `observed ${peak} concurrent files at limit ${limit}`);
}

test("root test command bounds parallelism by default and discovers each test group once", (t) => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.scripts.test, "node scripts/run-tests.mjs");
  const result = run(t, []);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  verifyFiles(result.events, Math.min(2, Math.max(1, availableParallelism() - 1)));
});

test("both forwarded forms and the environment cap reach the runner before the globs", (t) => {
  for (const [args, settings, expected] of [
    [["--test-concurrency=1"], {}, 1],
    [["--test-concurrency", "2"], {}, 2],
    [[], { TEST_CONCURRENCY: "1" }, 1],
    [["--test-concurrency=2"], { TEST_CONCURRENCY: "2" }, 2],
  ]) {
    const result = run(t, args, settings);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    verifyFiles(result.events, expected);
  }
});

test("Node's largest supported limit is valid", (t) => {
  const result = run(t, ["--test-concurrency=4294967295"], {}, [files[0]]);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.deepEqual(result.events, [`+${files[0]} --test-concurrency=4294967295`, `-${files[0]}`]);
});

test("invalid or conflicting limits fail before any test file starts", (t) => {
  for (const [args, settings] of [
    [["--test-concurrency"]],
    [["--test-concurrency=0"]],
    [["--test-concurrency=1.5"]],
    [["--test-concurrency=4294967296"]],
    [[], { TEST_CONCURRENCY: "" }],
    [[], { TEST_CONCURRENCY: "-1" }],
    [["--test-concurrency=1", "--test-concurrency=2"]],
    [["--test-concurrency=2"], { TEST_CONCURRENCY: "1" }],
  ]) {
    const result = run(t, args, settings);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /positive integer/);
    assert.deepEqual(result.events, []);
  }
});

test("a failing case propagates the Node runner status without skipping the rest", (t) => {
  const result = run(t, ["--test-concurrency=2"], { FAIL_FILE: files[0] });
  assert.equal(result.status, 1);
  assert.match(result.stdout + result.stderr, /intentional fixture failure/);
  verifyFiles(result.events, 2);
});
