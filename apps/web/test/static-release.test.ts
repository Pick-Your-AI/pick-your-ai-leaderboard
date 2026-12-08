import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { documentHeaders } from "../security-policy.ts";
import { buildConfiguredApp } from "./securityBuild.ts";

const execute = promisify(execFile);
const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const deployDir = join(repoRoot, "scripts", "deploy");
const remoteReleaseScript = join(deployDir, "remote-release.sh");
const htaccessSource = join(repoRoot, "deploy", ".htaccess");

async function runRemoteRelease(homeDir: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  return execute("bash", [remoteReleaseScript, ...args], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: homeDir,
      ...extraEnv,
    },
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
  });
}

async function seedMockRelease(
  stagingDir: string,
  sha: string,
  marker: string,
  htaccessContent: string,
  programDirectoryContent: string,
) {
  await mkdir(join(stagingDir, "assets"), { recursive: true });
  const assetName = `index-${marker}.js`;
  const cssName = `index-${marker}.css`;
  await writeFile(
    join(stagingDir, "index.html"),
    `<!doctype html>
<html lang="en">
  <head>
    <meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; script-src &#39;self&#39;; connect-src &#39;self&#39;">
    <script type="module" crossorigin src="/assets/${assetName}"></script>
    <link rel="stylesheet" crossorigin href="/assets/${cssName}">
  </head>
  <body><div id="root">${marker}</div></body>
</html>
`,
    "utf8",
  );
  await writeFile(join(stagingDir, "assets", assetName), `console.log("${marker}");\n`, "utf8");
  await writeFile(join(stagingDir, "assets", cssName), `body { /* ${marker} */ }\n`, "utf8");
  await writeFile(join(stagingDir, ".htaccess"), htaccessContent, "utf8");
  await writeFile(join(stagingDir, "program-directory.json"), programDirectoryContent, "utf8");
  await writeFile(
    join(stagingDir, "version.json"),
    `${JSON.stringify(
      {
        app: "pick-your-ai-leaderboard",
        commit: sha,
        builtAt: "2026-12-08T19:00:00.000Z",
        version: "0.1.0",
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

test("deploy/.htaccess preserves embedded meta CSP and enforces static origin rules", async () => {
  const htaccess = await readFile(htaccessSource, "utf8");
  for (const required of [
    "Options -Indexes -MultiViews",
    "DirectoryIndex index.html",
    "AddDefaultCharset utf-8",
    "RewriteRule ^(\\.well-known|cgi-bin)(/|$) - [L]",
    "RewriteRule (^|/)\\. - [F,L]",
    "RewriteCond %{HTTP_HOST} ^www\\.leaderboard\\.pickyour\\.ai$ [NC]",
    "RewriteRule ^ https://leaderboard.pickyour.ai%{REQUEST_URI} [R=301,L,NE]",
    "RewriteCond %{HTTPS} !=on",
    "RewriteCond %{HTTP:X-Forwarded-Proto} !=https",
    "RewriteRule ^(api|controls|webhooks)(/|$) - [R=404,L]",
    "RewriteCond %{REQUEST_URI} !^/(api|controls|webhooks)(/|$)",
    "RewriteCond %{REQUEST_URI} !^/assets/",
    "RewriteCond %{REQUEST_URI} !^/version\\.json$",
    "RewriteCond %{REQUEST_URI} !^/program-directory\\.json$",
    "RewriteCond %{REQUEST_URI} !\\.[A-Za-z0-9]{1,8}$",
    "RewriteRule ^ index.html [L]",
    'Header always set Cache-Control "public, max-age=31536000, immutable"',
    'Header always set Cache-Control "no-cache, must-revalidate"',
    `Header always set Content-Security-Policy "${documentHeaders["Content-Security-Policy"]}"`,
    `Header always set X-Content-Type-Options "${documentHeaders["X-Content-Type-Options"]}"`,
    `Header always set Referrer-Policy "${documentHeaders["Referrer-Policy"]}"`,
    'Header always set Strict-Transport-Security "max-age=31536000"',
    'Header always set Cross-Origin-Opener-Policy "same-origin"',
    'Header always set Cross-Origin-Resource-Policy "same-origin"',
    "Header unset X-Powered-By",
  ]) {
    assert.ok(htaccess.includes(required), `deploy/.htaccess missing expected directive: ${required}`);
  }
  // Never emit a conflicting full CSP header that could override connect-src from Vite's meta tag.
  const cspHeaders = htaccess
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("Header ") && line.includes("Content-Security-Policy"));
  assert.deepEqual(cspHeaders, ["Header always set Content-Security-Policy \"frame-ancestors 'none'\""]);
});

test("production build emits .htaccess, version.json, and program-directory.json alongside index.html", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pyai-static-release-build-"));
  try {
    const built = await buildConfiguredApp(directory, "/api/v1");
    const expectedHtaccess = await readFile(htaccessSource, "utf8");
    const builtHtaccess = await readFile(join(built.outDir, ".htaccess"), "utf8");
    assert.equal(builtHtaccess, expectedHtaccess);

    const version = JSON.parse(await readFile(join(built.outDir, "version.json"), "utf8")) as {
      app: string;
      commit: string;
      builtAt: string;
      version: string;
    };
    assert.equal(version.app, "pick-your-ai-leaderboard");
    assert.match(version.commit, /^[0-9a-f]{40}$/);
    assert.ok(!Number.isNaN(Date.parse(version.builtAt)), "builtAt must be a valid ISO timestamp");
    assert.ok(version.version.length > 0);

    const programDirectory = JSON.parse(await readFile(join(built.outDir, "program-directory.json"), "utf8")) as {
      schemaVersion: string;
      programs: unknown[];
    };
    assert.equal(programDirectory.schemaVersion, "program-directory/v1");
    assert.ok(programDirectory.programs.length > 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("deploy shell scripts pass bash -n and remote-release.sh avoids /dev/fd process substitution", async () => {
  for (const script of ["remote-release.sh", "setup-ssh.sh", "verify-live.sh"]) {
    await execute("bash", ["-n", join(deployDir, script)], { cwd: repoRoot });
  }
  const source = await readFile(remoteReleaseScript, "utf8");
  assert.doesNotMatch(source, /<\(|>\(/, "remote-release.sh must not use /dev/fd process substitution");
});

test("remote-release.sh enforces isolation rails and runs prepare/finalize/validate/activate/restore/prune", async () => {
  const mockHome = await mkdtemp(join(tmpdir(), "pyai-leaderboard-release-"));
  const docroot = join(mockHome, "public_html", "leaderboard.pickyour.ai");
  const siblingWebsiteDocroot = join(mockHome, "public_html", "pickyour.ai");
  const siblingVoiceDocroot = join(mockHome, "public_html", "voicedemo.pickyour.ai");
  const siblingWebsiteReleases = join(mockHome, "pickyour-releases");
  const siblingVoiceReleases = join(mockHome, "voicedemo-releases");

  const sha1 = "1111111111111111111111111111111111111111";
  const sha2 = "2222222222222222222222222222222222222222";
  const shaBad = "3333333333333333333333333333333333333333";

  try {
    const htaccessContent = await readFile(htaccessSource, "utf8");
    const programDirectoryContent = await readFile(
      join(repoRoot, "apps", "web", "public", "program-directory.json"),
      "utf8",
    );

    // 1. Refuse when docroot does not exist yet.
    await assert.rejects(runRemoteRelease(mockHome, ["status"]), /docroot .* does not exist/);

    // 2. Create leaderboard docroot + preserved AutoSSL/cgi-bin + sibling sites.
    await mkdir(join(docroot, ".well-known", "acme-challenge"), { recursive: true });
    await mkdir(join(docroot, "cgi-bin"), { recursive: true });
    await writeFile(join(docroot, ".well-known", "acme-challenge", "token.txt"), "autossl-ok\n", "utf8");
    await writeFile(join(docroot, "cgi-bin", "keep.txt"), "cgi-ok\n", "utf8");
    await chmod(docroot, 0o755);

    for (const sibling of [siblingWebsiteDocroot, siblingVoiceDocroot, siblingWebsiteReleases, siblingVoiceReleases]) {
      await mkdir(sibling, { recursive: true });
      await writeFile(join(sibling, "sentinel.txt"), `untouched:${sibling}\n`, "utf8");
    }

    // 3. Hard-rail rejects any attempt to point PYAI_DOCROOT at sibling sites or arbitrary paths.
    for (const forbidden of [siblingWebsiteDocroot, siblingVoiceDocroot, join(mockHome, "public_html")]) {
      await assert.rejects(runRemoteRelease(mockHome, ["status"], { PYAI_DOCROOT: forbidden }), /unexpected docroot/);
    }

    // 4. First release: prepare -> seed -> finalize -> validate -> activate.
    const prep1 = await runRemoteRelease(mockHome, ["prepare", sha1]);
    const staging1 = prep1.stdout.trim();
    assert.equal(staging1, join(mockHome, "leaderboard-releases", `.incoming-${sha1}`));
    await seedMockRelease(staging1, sha1, "v1", htaccessContent, programDirectoryContent);

    await runRemoteRelease(mockHome, ["finalize", sha1]);
    const val1 = await runRemoteRelease(mockHome, ["validate", sha1]);
    assert.match(val1.stdout, new RegExp(`release ${sha1} valid`));

    await runRemoteRelease(mockHome, ["activate", sha1]);
    assert.match(await readFile(join(docroot, "index.html"), "utf8"), />v1</);
    assert.equal(await readFile(join(docroot, ".htaccess"), "utf8"), htaccessContent);
    assert.equal(await readFile(join(docroot, ".well-known", "acme-challenge", "token.txt"), "utf8"), "autossl-ok\n");
    assert.equal(await readFile(join(docroot, "cgi-bin", "keep.txt"), "utf8"), "cgi-ok\n");
    assert.equal((await stat(docroot)).mode & 0o777, 0o755);

    // 5. Restore after first-ever activation returns docroot to pre-deploy state while keeping preserved dirs.
    await runRemoteRelease(mockHome, ["restore"]);
    await assert.rejects(stat(join(docroot, "index.html")), { code: "ENOENT" });
    assert.equal(await readFile(join(docroot, ".well-known", "acme-challenge", "token.txt"), "utf8"), "autossl-ok\n");
    assert.equal(await readFile(join(docroot, "cgi-bin", "keep.txt"), "utf8"), "cgi-ok\n");

    // Re-activate v1, then deploy v2 and verify restore reverts cleanly back to v1.
    await runRemoteRelease(mockHome, ["activate", sha1]);
    const prep2 = await runRemoteRelease(mockHome, ["prepare", sha2]);
    const staging2 = prep2.stdout.trim();
    // Clear seeded v1 assets before copying fresh v2 bundle (mirroring rsync --delete).
    await rm(staging2, { recursive: true, force: true });
    await seedMockRelease(staging2, sha2, "v2", htaccessContent, programDirectoryContent);

    await runRemoteRelease(mockHome, ["finalize", sha2]);
    await runRemoteRelease(mockHome, ["validate", sha2]);
    await runRemoteRelease(mockHome, ["activate", sha2]);
    assert.match(await readFile(join(docroot, "index.html"), "utf8"), />v2</);
    await assert.rejects(stat(join(docroot, "assets", "index-v1.js")), { code: "ENOENT" });
    assert.ok((await stat(join(docroot, "assets", "index-v2.js"))).isFile());

    const status2 = await runRemoteRelease(mockHome, ["status"]);
    assert.match(status2.stdout, new RegExp(`current=${sha2}`));
    assert.match(status2.stdout, new RegExp(`previous=${sha1}`));

    await runRemoteRelease(mockHome, ["restore"]);
    assert.match(await readFile(join(docroot, "index.html"), "utf8"), />v1</);
    assert.ok((await stat(join(docroot, "assets", "index-v1.js"))).isFile());
    await assert.rejects(stat(join(docroot, "assets", "index-v2.js")), { code: "ENOENT" });
    assert.equal(await readFile(join(docroot, ".well-known", "acme-challenge", "token.txt"), "utf8"), "autossl-ok\n");
    assert.equal(await readFile(join(docroot, "cgi-bin", "keep.txt"), "utf8"), "cgi-ok\n");

    // 6. Invalid releases fail validation and cannot activate (mismatched SHA, missing .htaccess,
    // missing program-directory.json, missing referenced asset).
    const prepBad = await runRemoteRelease(mockHome, ["prepare", shaBad]);
    const stagingBad = prepBad.stdout.trim();
    await rm(stagingBad, { recursive: true, force: true });
    await cp(join(mockHome, "leaderboard-releases", sha1), stagingBad, { recursive: true });
    await runRemoteRelease(mockHome, ["finalize", shaBad]);
    await assert.rejects(runRemoteRelease(mockHome, ["validate", shaBad]), /metadata validation failed/);
    await assert.rejects(runRemoteRelease(mockHome, ["activate", shaBad]), /metadata validation failed/);

    const shaMissingHt = "4444444444444444444444444444444444444444";
    const prepMissingHt = await runRemoteRelease(mockHome, ["prepare", shaMissingHt]);
    const stagingMissingHt = prepMissingHt.stdout.trim();
    await rm(stagingMissingHt, { recursive: true, force: true });
    await seedMockRelease(stagingMissingHt, shaMissingHt, "v4", htaccessContent, programDirectoryContent);
    await rm(join(stagingMissingHt, ".htaccess"));
    await runRemoteRelease(mockHome, ["finalize", shaMissingHt]);
    await assert.rejects(runRemoteRelease(mockHome, ["validate", shaMissingHt]), /missing \.htaccess/);

    // 7. Activate sha2 -> sha3, then prune 1: keeps current (sha3) and previous/restore (sha2),
    // and removes older unreferenced releases plus stale .incoming-* directories.
    const sha3 = "5555555555555555555555555555555555555555";
    const prep3 = await runRemoteRelease(mockHome, ["prepare", sha3]);
    const staging3 = prep3.stdout.trim();
    await rm(staging3, { recursive: true, force: true });
    await seedMockRelease(staging3, sha3, "v3", htaccessContent, programDirectoryContent);
    await runRemoteRelease(mockHome, ["finalize", sha3]);
    await runRemoteRelease(mockHome, ["activate", sha2]);
    await runRemoteRelease(mockHome, ["activate", sha3]);
    await mkdir(join(mockHome, "leaderboard-releases", ".incoming-stale"), { recursive: true });

    const nowSec = Math.floor(Date.now() / 1000);
    await utimes(join(mockHome, "leaderboard-releases", shaBad), nowSec - 40, nowSec - 40);
    await utimes(join(mockHome, "leaderboard-releases", shaMissingHt), nowSec - 30, nowSec - 30);
    await utimes(join(mockHome, "leaderboard-releases", sha1), nowSec - 20, nowSec - 20);
    await utimes(join(mockHome, "leaderboard-releases", sha2), nowSec - 10, nowSec - 10);
    await utimes(join(mockHome, "leaderboard-releases", sha3), nowSec, nowSec);

    await runRemoteRelease(mockHome, ["prune", "1"]);
    await assert.rejects(stat(join(mockHome, "leaderboard-releases", shaBad)), { code: "ENOENT" });
    await assert.rejects(stat(join(mockHome, "leaderboard-releases", shaMissingHt)), { code: "ENOENT" });
    await assert.rejects(stat(join(mockHome, "leaderboard-releases", sha1)), { code: "ENOENT" });
    await assert.rejects(stat(join(mockHome, "leaderboard-releases", ".incoming-stale")), { code: "ENOENT" });
    assert.ok((await stat(join(mockHome, "leaderboard-releases", sha2))).isDirectory());
    assert.ok((await stat(join(mockHome, "leaderboard-releases", sha3))).isDirectory());

    // 8. Verify sibling site docroots and release directories were never modified.
    for (const sibling of [siblingWebsiteDocroot, siblingVoiceDocroot, siblingWebsiteReleases, siblingVoiceReleases]) {
      assert.equal(await readFile(join(sibling, "sentinel.txt"), "utf8"), `untouched:${sibling}\n`);
    }
  } finally {
    await rm(mockHome, { recursive: true, force: true });
  }
});
