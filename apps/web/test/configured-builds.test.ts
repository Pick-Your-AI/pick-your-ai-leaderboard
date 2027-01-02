import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { browserEndpoint } from "../browser/endpoint.ts";
import setup, { configuredBuild } from "../browser/configured-builds.ts";

async function fixture(directory: string, define: Record<string, string>) {
  await mkdir(directory);
  await writeFile(join(directory, "index.html"), JSON.stringify(define));
}

test("concurrent readers see one complete build per exact set of public overrides", async (t) => {
  t.after(await setup());
  let builds = 0;
  const build = async (directory: string, define: Record<string, string>) => {
    builds++;
    await fixture(directory, define);
  };
  const results = await Promise.all(
    Array.from({ length: 5 }, async () => {
      const path = await configuredBuild("/controls", undefined, build);
      const actual = JSON.parse(await readFile(join(path, "index.html"), "utf8"));
      assert.deepEqual(actual, { "import.meta.env.VITE_PUBLIC_CONTROLS_BASE": JSON.stringify("/controls") });
      return path;
    }),
  );
  assert.equal(new Set(results).size, 1);
  assert.equal(builds, 1);

  const variants = [
    await configuredBuild("/controls", "/api/v1", build),
    await configuredBuild("/controls", "", build),
    await configuredBuild("", "/api/v1", build),
    await configuredBuild("http://accounts.example.invalid/controls", "/api/v1", build),
    await configuredBuild("https://accounts.example.invalid/controls/", "/api/v1", build),
  ];
  assert.equal(new Set([...results, ...variants]).size, 6);
  assert.equal(builds, 6);
});

test("separate runs own their artifacts and remove partial output on failure", async () => {
  const listeners = process.listenerCount("exit");
  const cleanup = await setup();
  const root = process.env.PYAI_BROWSER_BUILDS!;
  try {
    const first = await configuredBuild("/controls", undefined, fixture);
    const cleanupSecond = await setup();
    const second = process.env.PYAI_BROWSER_BUILDS!;
    try {
      assert.notEqual(await configuredBuild("/controls", undefined, fixture), first);
      const fail = async (path: string) => {
        await mkdir(path);
        throw new Error("Synthetic build failed");
      };
      await assert.rejects(configuredBuild("", "/api/v1", fail), /Synthetic build failed/);
      await assert.rejects(configuredBuild("", "/api/v1", fixture), /Another worker failed/);
    } finally {
      await cleanupSecond();
    }
    assert.ok(!existsSync(second));
    assert.equal(await configuredBuild("/controls", undefined, fixture), first);
    assert.ok(existsSync(first));
  } finally {
    await cleanup();
  }
  assert.ok(!existsSync(root));
  assert.equal(process.listenerCount("exit"), listeners);
});

test("parallel invocations use separate loopback endpoints and evidence directories", () => {
  assert.deepEqual(browserEndpoint("4187"), {
    port: 4187,
    baseURL: "http://127.0.0.1:4187",
    outputDir: "../../test-results/browser",
    reportDir: "../../playwright-report",
  });
  for (const port of [1024, 4188, 65535]) {
    assert.deepEqual(browserEndpoint(String(port)), {
      port,
      baseURL: `http://127.0.0.1:${port}`,
      outputDir: `../../test-results/browser-${port}`,
      reportDir: `../../test-results/playwright-report-${port}`,
    });
  }
  for (const bad of ["", "1023", "65536", "04187", "4188.0", "0x105c", "4188 ", "4188 --host localhost"]) {
    assert.throws(() => browserEndpoint(bad), /PYAI_BROWSER_PORT/);
  }
});

test("a skipped Playwright teardown removes only the run's own builds and preserves failure", async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), "browser-cleanup-"));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const sibling = join(sandbox, "other-run");
  await mkdir(sibling);
  const child = spawnSync(process.execPath, ["--input-type=module"], {
    cwd: import.meta.dirname,
    env: { ...process.env, TMPDIR: sandbox, TEMP: sandbox, TMP: sandbox, PYAI_BROWSER_BUILDS: sibling },
    timeout: 5_000,
    encoding: "utf8",
    input: `
      import setup from "../browser/configured-builds.ts";
      import { writeFileSync } from "node:fs";
      import { join } from "node:path";
      const previous = process.env.PYAI_BROWSER_BUILDS;
      await setup();
      writeFileSync(join(process.env.PYAI_BROWSER_BUILDS, "partial"), "fixture");
      process.env.PYAI_BROWSER_BUILDS = previous;
      process.exit(7);
    `,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 7, child.stderr);
  assert.deepEqual(await readdir(sandbox), ["other-run"]);
  assert.deepEqual(await readdir(sibling), []);
});
