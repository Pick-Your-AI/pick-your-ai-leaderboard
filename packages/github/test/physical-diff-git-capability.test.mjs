import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { GIT_CAPABILITY_ERROR, readPinnedGitDiff } from "../src/physical-diff.ts";

// A synthetic `git` on PATH stands in for an older build that rejects
// --no-lazy-fetch with a long usage text. No real repository is read.
const before = "1".repeat(40);
const after = "2".repeat(40);

async function withFakeGit(t, script) {
  const directory = await mkdtemp(join(tmpdir(), "physical-git-capability-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const log = join(directory, "calls.log");
  await writeFile(join(directory, "git"), `#!/bin/sh\necho "$*" >> "${log}"\n${script}\n`);
  await chmod(join(directory, "git"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${directory}${delimiter}${path}`;
  t.after(() => {
    process.env.PATH = path;
  });
  return { directory, log };
}

test(
  "unsupported Git reports a fixed capability error before repository reads",
  { skip: process.platform === "win32" },
  async (t) => {
    const { directory, log } = await withFakeGit(
      t,
      'for i in $(seq 1 200); do echo "unknown option: --no-lazy-fetch usage: git [--version] [--help] [-C <path>]" >&2; done\nexit 129',
    );
    const repositoryPath = join(directory, "private-repository-path");
    await assert.rejects(readPinnedGitDiff({ repositoryPath, before, after, maxBytes: 64 }), (error) => {
      assert.equal(error.message, GIT_CAPABILITY_ERROR);
      assert.doesNotMatch(error.message, /private-repository-path|unknown option|maxBuffer/);
      return true;
    });
    const calls = (await readFile(log, "utf8")).trim().split("\n");
    assert.deepEqual(calls, ["--no-lazy-fetch --version"]);
  },
);

test(
  "supported Git passes the capability check and continues to repository reads",
  { skip: process.platform === "win32" },
  async (t) => {
    const { directory, log } = await withFakeGit(
      t,
      'case "$*" in "--no-lazy-fetch --version") echo "git version 9.9.9"; exit 0;; esac\necho "fatal: not a git repository" >&2\nexit 128',
    );
    await assert.rejects(
      readPinnedGitDiff({ repositoryPath: join(directory, "repo"), before, after }),
      (error) => error.message !== GIT_CAPABILITY_ERROR,
    );
    const calls = (await readFile(log, "utf8")).trim().split("\n");
    assert.equal(calls[0], "--no-lazy-fetch --version");
    assert.match(calls[1], /^--no-replace-objects --no-lazy-fetch .* rev-parse --show-object-format=storage$/);
  },
);
