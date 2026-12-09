import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  access,
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { documentHeaders, documentPolicy } from "../security-policy.ts";
import { buildConfiguredApp, webRoot } from "./securityBuild.ts";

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
  const encodedPolicy = documentPolicy.replaceAll("'", "&#39;");
  await writeFile(
    join(stagingDir, "index.html"),
    `<!doctype html>
<html lang="en">
  <head>
    <meta http-equiv="Content-Security-Policy" content="${encodedPolicy}">
    <meta name="robots" content="noindex" />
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
        apiBase: "/api/v1",
        controlsEnabled: true,
        indexingAllowed: false,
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
    "RewriteCond %{REQUEST_URI} !^/\\.well-known/(?:[^/.][^/]*/)*[^/.][^/]*$",
    "RewriteRule (^|/)\\. - [F,L]",
    "RewriteRule ^(\\.well-known|cgi-bin)(/|$) - [NC,L]",
    "RewriteCond %{HTTP_HOST} ^www\\.leaderboard\\.pickyour\\.ai(?::\\d+)?$ [NC]",
    "RewriteRule ^(.*)$ https://leaderboard.pickyour.ai/$1 [R=301,L]",
    "RewriteCond %{HTTPS} !=on",
    "RewriteCond %{HTTP:X-Forwarded-Proto} !=https",
    "RewriteRule ^(api|controls|webhooks)(/|$) - [NC,R=404,L]",
    "RewriteCond %{REQUEST_URI} !^/(api|controls|webhooks)(/|$) [NC]",
    "RewriteCond %{REQUEST_URI} !^/assets/ [NC]",
    "RewriteCond %{REQUEST_URI} !^/version\\.json$ [NC]",
    "RewriteCond %{REQUEST_URI} !^/program-directory\\.json$ [NC]",
    "RewriteCond %{REQUEST_URI} !\\.(?:js|mjs|cjs|css|map|json|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|webmanifest|xml|txt|pdf|wasm)$ [NC]",
    "RewriteRule ^ index.html [L]",
    "Header always set Cache-Control \"public, max-age=31536000, immutable\" \"expr=%{REQUEST_STATUS} in {'200', '206', '304'}\"",
    "Header always set Cache-Control \"no-cache, must-revalidate\" \"expr=!(%{REQUEST_STATUS} in {'200', '206', '304'})\"",
    'Header always set Cache-Control "no-cache, must-revalidate"',
    `Header always set Content-Security-Policy "${documentHeaders["Content-Security-Policy"]}"`,
    `Header always set X-Content-Type-Options "${documentHeaders["X-Content-Type-Options"]}"`,
    `Header always set Referrer-Policy "${documentHeaders["Referrer-Policy"]}"`,
    'Header always set Strict-Transport-Security "max-age=31536000" env=HTTPS',
    'Header always set Cross-Origin-Opener-Policy "same-origin"',
    'Header always set Cross-Origin-Resource-Policy "same-origin"',
    "Header unset X-Powered-By",
    "Header always unset X-Powered-By",
  ]) {
    assert.ok(htaccess.includes(required), `deploy/.htaccess missing expected directive: ${required}`);
  }
  assert.doesNotMatch(
    htaccess,
    /RewriteRule[^\n]*%\{HTTP_HOST\}/,
    "deploy/.htaccess must not reflect untrusted HTTP_HOST in redirect targets",
  );
  // Never emit a conflicting full CSP header that could override connect-src from Vite's meta tag.
  const cspHeaders = htaccess
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("Header ") && line.includes("Content-Security-Policy"));
  assert.deepEqual(cspHeaders, ["Header always set Content-Security-Policy \"frame-ancestors 'none'\""]);
});

async function buildWithProcessEnv(directory: string, extraEnv: Record<string, string | undefined>) {
  const envDir = join(directory, "empty-env");
  const outDir = join(directory, "dist");
  await mkdir(envDir, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("VITE_") || key === "PYAI_COMMIT_SHA" || key === "SOURCE_SHA") delete env[key];
  }
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value !== undefined) env[key] = value;
  }
  const script = `
import { build } from "vite";
const [envDir, outDir] = process.argv.slice(1);
await build({ envDir, mode: "production", logLevel: "error", build: { outDir, emptyOutDir: true } });
`;
  await execute(process.execPath, ["--input-type=module", "--eval", script, envDir, outDir], {
    cwd: webRoot,
    env,
    timeout: 60_000,
    maxBuffer: 1024 * 1024,
  });
  const html = await readFile(join(outDir, "index.html"), "utf8");
  const assets = join(outDir, "assets");
  const javascript = (
    await Promise.all(
      (await readdir(assets))
        .filter((name) => name.endsWith(".js"))
        .map((name) => readFile(join(assets, name), "utf8")),
    )
  ).join("\n");
  return { outDir, html, javascript };
}

test("production build emits .htaccess, version.json, robots gate, and live /api/v1 + /controls defaults", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pyai-static-release-build-"));
  const savedPyaiSha = process.env.PYAI_COMMIT_SHA;
  const savedSourceSha = process.env.SOURCE_SHA;
  delete process.env.PYAI_COMMIT_SHA;
  delete process.env.SOURCE_SHA;
  try {
    const built = await buildConfiguredApp(directory, "/api/v1");
    const expectedHtaccess = await readFile(htaccessSource, "utf8");
    const builtHtaccess = await readFile(join(built.outDir, ".htaccess"), "utf8");
    assert.equal(builtHtaccess, expectedHtaccess);
    assert.match(built.html, /<meta name="robots" content="noindex"\s*\/?>/);
    assert.ok(built.html.includes("connect-src &#39;self&#39;;"));
    assert.ok(
      built.javascript.includes("/controls"),
      "default production build must wire VITE_PUBLIC_CONTROLS_BASE=/controls",
    );

    const version = JSON.parse(await readFile(join(built.outDir, "version.json"), "utf8")) as {
      app: string;
      commit: string;
      builtAt: string;
      version: string;
      apiBase: string;
      controlsEnabled: boolean;
      indexingAllowed: boolean;
    };
    assert.equal(version.app, "pick-your-ai-leaderboard");
    assert.match(version.commit, /^[0-9a-f]{40}$/);
    assert.ok(!Number.isNaN(Date.parse(version.builtAt)), "builtAt must be a valid ISO timestamp");
    assert.ok(version.version.length > 0);
    assert.equal(version.apiBase, "/api/v1");
    assert.equal(version.controlsEnabled, true);
    assert.equal(version.indexingAllowed, false);

    const programDirectory = JSON.parse(await readFile(join(built.outDir, "program-directory.json"), "utf8")) as {
      schemaVersion: string;
      programs: unknown[];
    };
    assert.equal(programDirectory.schemaVersion, "program-directory/v1");
    assert.ok(programDirectory.programs.length > 0);
  } finally {
    if (savedPyaiSha !== undefined) process.env.PYAI_COMMIT_SHA = savedPyaiSha;
    if (savedSourceSha !== undefined) process.env.SOURCE_SHA = savedSourceSha;
    await rm(directory, { recursive: true, force: true });
  }
});

test("VITE_ALLOW_INDEXING=1 omits robots noindex while preserving CSP and version.json contract", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pyai-indexing-build-"));
  try {
    const built = await buildWithProcessEnv(directory, {
      VITE_PUBLIC_API_BASE: "/api/v1",
      VITE_PUBLIC_CONTROLS_BASE: "/controls",
      VITE_ALLOW_INDEXING: "1",
    });
    assert.doesNotMatch(built.html, /name="robots"/i);
    assert.ok(built.html.includes('http-equiv="Content-Security-Policy"'));
    assert.ok(built.html.includes("connect-src &#39;self&#39;;"));
    const version = JSON.parse(await readFile(join(built.outDir, "version.json"), "utf8")) as {
      apiBase: string;
      controlsEnabled: boolean;
      indexingAllowed: boolean;
    };
    assert.equal(version.apiBase, "/api/v1");
    assert.equal(version.controlsEnabled, true);
    assert.equal(version.indexingAllowed, true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("production build rejects VITE_UI_MODE=prototype, invalid VITE_ALLOW_INDEXING, and unknown VITE_* keys", async () => {
  for (const [label, extraEnv, pattern] of [
    ["prototype UI mode", { VITE_UI_MODE: "prototype" }, /Invalid VITE_UI_MODE/],
    ["invalid indexing flag", { VITE_ALLOW_INDEXING: "true" }, /Invalid VITE_ALLOW_INDEXING/],
    [
      "disallowed VITE secret key",
      { VITE_SECRET_TOKEN: "never-bundle-this-token" },
      /Disallowed build environment variable "VITE_SECRET_TOKEN"/,
    ],
  ] as const) {
    const directory = await mkdtemp(join(tmpdir(), "pyai-reject-build-"));
    try {
      await assert.rejects(buildWithProcessEnv(directory, extraEnv), pattern, label);
      await assert.rejects(access(join(directory, "dist", "index.html")), { code: "ENOENT" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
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
  const shaSymlink = "4444444444444444444444444444444444444444";
  const sha3 = "5555555555555555555555555555555555555555";

  try {
    const htaccessContent = await readFile(htaccessSource, "utf8");
    const programDirectoryContent = await readFile(
      join(repoRoot, "apps", "web", "public", "program-directory.json"),
      "utf8",
    );

    // 1. Refuse when docroot does not exist yet or is a symlink to a sibling docroot.
    await assert.rejects(runRemoteRelease(mockHome, ["status"]), /public_html|does not exist/);
    for (const sibling of [siblingWebsiteDocroot, siblingVoiceDocroot, siblingWebsiteReleases, siblingVoiceReleases]) {
      await mkdir(sibling, { recursive: true });
      await writeFile(join(sibling, "sentinel.txt"), `untouched:${sibling}\n`, "utf8");
    }
    await symlink(siblingWebsiteDocroot, docroot);
    await assert.rejects(runRemoteRelease(mockHome, ["status"]), /does not exist or is a symlink/);
    await rm(docroot);

    // 2. Create real leaderboard docroot + preserved AutoSSL/cgi-bin.
    await mkdir(join(docroot, ".well-known", "acme-challenge"), { recursive: true });
    await mkdir(join(docroot, "cgi-bin"), { recursive: true });
    await writeFile(join(docroot, ".well-known", "acme-challenge", "token.txt"), "autossl-ok\n", "utf8");
    await writeFile(join(docroot, "cgi-bin", "keep.txt"), "cgi-ok\n", "utf8");
    await chmod(docroot, 0o755);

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
    await runRemoteRelease(mockHome, ["restore", sha1]);
    await assert.rejects(stat(join(docroot, "index.html")), { code: "ENOENT" });
    assert.equal(await readFile(join(docroot, ".well-known", "acme-challenge", "token.txt"), "utf8"), "autossl-ok\n");
    assert.equal(await readFile(join(docroot, "cgi-bin", "keep.txt"), "utf8"), "cgi-ok\n");

    // Re-activate v1; verify prepare seeds from current release (sha1), then deploy v2 and restore back to v1.
    await runRemoteRelease(mockHome, ["activate", sha1]);
    const prep2 = await runRemoteRelease(mockHome, ["prepare", sha2]);
    const staging2 = prep2.stdout.trim();
    assert.ok((await stat(join(staging2, "assets", "index-v1.js"))).isFile(), "prepare must seed from current release");
    await rm(staging2, { recursive: true, force: true });
    await seedMockRelease(staging2, sha2, "v2", htaccessContent, programDirectoryContent);

    await runRemoteRelease(mockHome, ["finalize", sha2]);
    await runRemoteRelease(mockHome, ["validate", sha2]);
    await runRemoteRelease(mockHome, ["activate", sha2]);
    assert.match(await readFile(join(docroot, "index.html"), "utf8"), />v2</);
    await assert.rejects(stat(join(docroot, "assets", "index-v1.js")), { code: "ENOENT" });
    assert.ok((await stat(join(docroot, "assets", "index-v2.js"))).isFile());

    // Pre-flight restore guard (C1/R3): if activate failed before sync (even for the active SHA),
    // `restore <sha> activating` must NOT downgrade or wipe the live docroot.
    await runRemoteRelease(mockHome, ["restore", shaBad, "activating"]);
    await runRemoteRelease(mockHome, ["restore", sha2, "activating"]);
    assert.match(await readFile(join(docroot, "index.html"), "utf8"), />v2</);

    const status2 = await runRemoteRelease(mockHome, ["status"]);
    assert.match(status2.stdout, new RegExp(`current=${sha2}`));
    assert.match(status2.stdout, new RegExp(`previous=${sha1}`));

    await runRemoteRelease(mockHome, ["restore", sha2]);
    assert.match(await readFile(join(docroot, "index.html"), "utf8"), />v1</);
    assert.ok((await stat(join(docroot, "assets", "index-v1.js"))).isFile());
    await assert.rejects(stat(join(docroot, "assets", "index-v2.js")), { code: "ENOENT" });
    assert.equal(await readFile(join(docroot, ".well-known", "acme-challenge", "token.txt"), "utf8"), "autossl-ok\n");
    assert.equal(await readFile(join(docroot, "cgi-bin", "keep.txt"), "utf8"), "cgi-ok\n");

    // Re-deploying the active SHA preserves the prior build so restore reverts to v1 rather than the rebuild.
    const prep1b = await runRemoteRelease(mockHome, ["prepare", sha1]);
    const staging1b = prep1b.stdout.trim();
    await rm(staging1b, { recursive: true, force: true });
    await seedMockRelease(staging1b, sha1, "v1b", htaccessContent, programDirectoryContent);
    await runRemoteRelease(mockHome, ["finalize", sha1]);
    await runRemoteRelease(mockHome, ["activate", sha1]);
    assert.match(await readFile(join(docroot, "index.html"), "utf8"), />v1b</);
    await runRemoteRelease(mockHome, ["restore", sha1]);
    assert.match(await readFile(join(docroot, "index.html"), "utf8"), />v1</);

    // 6. Finalize rejects invalid staging (mismatched SHA, symlinks, missing .htaccess) without destroying good releases.
    const prepBad = await runRemoteRelease(mockHome, ["prepare", shaBad]);
    const stagingBad = prepBad.stdout.trim();
    await rm(stagingBad, { recursive: true, force: true });
    await cp(join(mockHome, "leaderboard-releases", sha1), stagingBad, { recursive: true });
    await assert.rejects(runRemoteRelease(mockHome, ["finalize", shaBad]), /validation failed/);
    await assert.rejects(stat(join(mockHome, "leaderboard-releases", shaBad)), { code: "ENOENT" });

    // Symlink injection inside release assets must be rejected before finalize.
    const prepSym = await runRemoteRelease(mockHome, ["prepare", shaSymlink]);
    const stagingSym = prepSym.stdout.trim();
    await rm(stagingSym, { recursive: true, force: true });
    await seedMockRelease(stagingSym, shaSymlink, "vsym", htaccessContent, programDirectoryContent);
    await symlink(join(siblingWebsiteDocroot, "sentinel.txt"), join(stagingSym, "assets", "leak.txt"));
    await assert.rejects(runRemoteRelease(mockHome, ["finalize", shaSymlink]), /validation failed/);
    await rm(stagingSym, { recursive: true, force: true });
    await rm(stagingBad, { recursive: true, force: true });

    // Missing restore target dir must refuse to wipe live docroot (C1).
    await runRemoteRelease(mockHome, ["activate", sha2]);
    await writeFile(join(mockHome, "leaderboard-releases", ".state", "restore"), `${shaBad}\n`, "utf8");
    await assert.rejects(runRemoteRelease(mockHome, ["restore", sha2]), /refusing to wipe docroot/);
    assert.match(await readFile(join(docroot, "index.html"), "utf8"), />v2</);

    // 7. Activate sha3, then prune 1: keeps current (sha3) and previous/restore (sha2),
    // removes older unreferenced sha1 and old abandoned .incoming-stale (>60m), preserves fresh .incoming-active.
    const prep3 = await runRemoteRelease(mockHome, ["prepare", sha3]);
    const staging3 = prep3.stdout.trim();
    await rm(staging3, { recursive: true, force: true });
    await seedMockRelease(staging3, sha3, "v3", htaccessContent, programDirectoryContent);
    await runRemoteRelease(mockHome, ["finalize", sha3]);
    await runRemoteRelease(mockHome, ["activate", sha3]);

    const staleIncoming = join(mockHome, "leaderboard-releases", ".incoming-stale");
    const activeIncoming = join(mockHome, "leaderboard-releases", ".incoming-active");
    await mkdir(staleIncoming, { recursive: true });
    await mkdir(activeIncoming, { recursive: true });

    const nowSec = Math.floor(Date.now() / 1000);
    await utimes(staleIncoming, nowSec - 7200, nowSec - 7200);
    await utimes(join(mockHome, "leaderboard-releases", sha1), nowSec - 20, nowSec - 20);
    await utimes(join(mockHome, "leaderboard-releases", sha2), nowSec - 10, nowSec - 10);
    await utimes(join(mockHome, "leaderboard-releases", sha3), nowSec, nowSec);

    await runRemoteRelease(mockHome, ["prune", "1"]);
    await assert.rejects(stat(join(mockHome, "leaderboard-releases", sha1)), { code: "ENOENT" });
    await assert.rejects(stat(staleIncoming), { code: "ENOENT" });
    assert.ok((await stat(activeIncoming)).isDirectory(), "prune must preserve fresh in-flight staging dir");
    assert.ok((await stat(join(mockHome, "leaderboard-releases", sha2))).isDirectory());
    assert.ok((await stat(join(mockHome, "leaderboard-releases", sha3))).isDirectory());

    // 7b. prepare seeded from an old release refreshes staging mtime so prune cannot delete an active upload,
    // and finalize still enforces version.json / robots checks even when PYTHONOPTIMIZE=2 is set.
    await utimes(join(mockHome, "leaderboard-releases", sha3), nowSec - 7200, nowSec - 7200);
    const prepSeeded = await runRemoteRelease(mockHome, ["prepare", shaBad]);
    const seededStaging = prepSeeded.stdout.trim();
    await runRemoteRelease(mockHome, ["prune", "1"]);
    assert.ok((await stat(seededStaging)).isDirectory(), "prepare must refresh mtime of seeded staging dir");
    await assert.rejects(
      runRemoteRelease(mockHome, ["finalize", shaBad], { PYTHONOPTIMIZE: "2" }),
      /release .* validation failed/,
    );
    await rm(seededStaging, { recursive: true, force: true });

    // 8. Verify sibling site docroots and release directories were never modified.
    for (const sibling of [siblingWebsiteDocroot, siblingVoiceDocroot, siblingWebsiteReleases, siblingVoiceReleases]) {
      assert.equal(await readFile(join(sibling, "sentinel.txt"), "utf8"), `untouched:${sibling}\n`);
    }
  } finally {
    await rm(mockHome, { recursive: true, force: true });
  }
});
