import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Playwright passes the run's environment to new and replacement workers.
// Own cleanup here so a failed test cannot invalidate another worker's files.
export default async function setup() {
  const root = await mkdtemp(join(tmpdir(), "lb-builds-"));
  const previous = process.env.PYAI_BROWSER_BUILDS;
  process.env.PYAI_BROWSER_BUILDS = root;
  // A global timeout can exhaust Playwright's teardown budget. Exit handlers
  // must be synchronous and must only remove the directory this run created.
  const cleanupOnExit = () => rmSync(root, { recursive: true, force: true, maxRetries: 2 });
  process.once("exit", cleanupOnExit);
  return async () => {
    if (previous === undefined) delete process.env.PYAI_BROWSER_BUILDS;
    else process.env.PYAI_BROWSER_BUILDS = previous;
    await rm(root, { recursive: true, force: true });
    process.off("exit", cleanupOnExit);
  };
}

async function compile(outDir: string, define: Record<string, string>) {
  const { build } = await import("vite");
  await build({
    root: join(import.meta.dirname, ".."),
    define,
    build: { outDir, emptyOutDir: true },
    logLevel: "error",
  });
}

export async function configuredBuild(controlsBase: string, apiBase: string | undefined, build = compile) {
  const root = process.env.PYAI_BROWSER_BUILDS;
  if (!root) throw new Error("Playwright did not initialize the browser build directory");

  // The source tree and Vite config are common to this run. Hash the exact
  // overrides, preserving the difference between an empty and an unset value.
  const define: Record<string, string> = {
    "import.meta.env.VITE_PUBLIC_CONTROLS_BASE": JSON.stringify(controlsBase),
  };
  if (apiBase !== undefined) define["import.meta.env.VITE_PUBLIC_API_BASE"] = JSON.stringify(apiBase);
  const key = createHash("sha256").update(JSON.stringify(define)).digest("hex");
  const ready = join(root, key);
  const owner = ready + ".owner";
  const failed = join(owner, "failed");

  // mkdir elects a single builder across processes. Keep its claim until
  // teardown, and publish the complete output with one same-filesystem rename.
  try {
    await mkdir(owner);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const deadline = Date.now() + 40_000;
    while (!existsSync(ready)) {
      if (existsSync(failed)) throw new Error("Another worker failed to build the configured app");
      if (Date.now() >= deadline) throw new Error("Timed out waiting for the configured app build");
      await delay(50);
    }
    return ready;
  }

  try {
    const staging = join(owner, "dist");
    await build(staging, define);
    await rename(staging, ready);
    return ready;
  } catch (error) {
    await mkdir(failed);
    throw error;
  }
}
