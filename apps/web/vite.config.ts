import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import {
  allowedProductionViteEnvKeys,
  documentPolicy,
  documentHeaders,
  validateProductionBuildEnv,
  type ProductionBuildPolicy,
} from "./security-policy.ts";

const repoRoot = resolve(import.meta.dirname, "../..");
const htaccessPath = resolve(repoRoot, "deploy/.htaccess");
const rootPackagePath = resolve(repoRoot, "package.json");
const hex40 = /^[0-9a-f]{40}$/;
const robotsNoindexTag =
  /[ \t]*<meta\b(?=[^>]*\bname\s*=\s*(?:"robots"|'robots'))(?=[^>]*\bcontent\s*=\s*(?:"[^"]*\bnoindex\b[^"]*"|'[^']*\bnoindex\b[^']*'))[^>]*\/?>[ \t]*\r?\n?/gi;

function resolveCommit(env: NodeJS.ProcessEnv): string {
  const explicit = (env.PYAI_COMMIT_SHA || env.SOURCE_SHA || "").trim();
  if (explicit) {
    if (!hex40.test(explicit)) {
      throw new Error(`Invalid commit SHA in PYAI_COMMIT_SHA/SOURCE_SHA: "${explicit}"`);
    }
    return explicit;
  }
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString("utf8")
      .trim();
  } catch {
    const githubSha = (env.GITHUB_SHA || "").trim();
    return hex40.test(githubSha) ? githubSha : "unknown";
  }
}

function resolveBuiltAt(env: NodeJS.ProcessEnv): string {
  const epoch = (env.SOURCE_DATE_EPOCH || "").trim();
  if (epoch) {
    if (!/^[0-9]+$/.test(epoch)) {
      throw new Error(`Invalid SOURCE_DATE_EPOCH: "${epoch}"`);
    }
    const seconds = Number(epoch);
    const date = new Date(seconds * 1000);
    if (!Number.isSafeInteger(seconds) || Number.isNaN(date.getTime())) {
      throw new Error(`Invalid SOURCE_DATE_EPOCH: "${epoch}"`);
    }
    return date.toISOString();
  }
  return new Date().toISOString();
}

function buildVersionMetadata(env: NodeJS.ProcessEnv, buildPolicy: ProductionBuildPolicy) {
  const pkg = JSON.parse(readFileSync(rootPackagePath, "utf8")) as { version?: string };
  return {
    app: "pick-your-ai-leaderboard",
    commit: resolveCommit(env),
    builtAt: resolveBuiltAt(env),
    version: pkg.version ?? "0.1.0",
    apiBase: buildPolicy.apiBase,
    controlsEnabled: buildPolicy.controlsEnabled,
    indexingAllowed: buildPolicy.indexingAllowed,
  };
}

function parseDefinedString(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === "string" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export default defineConfig(() => {
  let buildPolicy: ProductionBuildPolicy = {
    policy: documentPolicy,
    apiBase: "/api/v1",
    controlsBase: "/controls",
    controlsEnabled: true,
    indexingAllowed: false,
  };
  return {
    plugins: [
      react(),
      {
        name: "bounded-preview-requests",
        configurePreviewServer(server) {
          // The preview command gives Node room for the 48 KiB request target
          // plus ordinary headers. Keep each application budget independent.
          // Capture one overflow header instead of silently truncating at 1,000.
          if ("maxHeadersCount" in server.httpServer) server.httpServer.maxHeadersCount = 1001;
          server.middlewares.use((request, response, next) => {
            let status = 0;
            let code = "";
            if (Buffer.byteLength(request.url ?? "", "latin1") > 48 * 1024) {
              status = 414;
              code = "query_too_large";
            } else {
              const fields = request.rawHeaders;
              let bytes = 2;
              // As in the public service, count parsed Latin-1 fields and normal
              // framing. Node omits leading OWS; this is not an exact wire cap.
              for (let index = 0; index < fields.length; index += 2)
                bytes +=
                  Buffer.byteLength(fields[index]!, "latin1") + Buffer.byteLength(fields[index + 1]!, "latin1") + 4;
              if (fields.length > 2000 || bytes > 16 * 1024) {
                status = 431;
                code = "headers_too_large";
              }
            }
            if (!status) return next();
            response.writeHead(status, {
              "Cache-Control": "no-store",
              "Content-Type": "text/plain; charset=utf-8",
              Connection: "close",
            });
            response.end(code);
          });
        },
      },
      {
        name: "production-document-csp",
        apply: "build",
        config(userConfig, { mode }) {
          const root = userConfig.root ? resolve(userConfig.root) : import.meta.dirname;
          const loaded =
            userConfig.envDir === false
              ? Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("VITE_")))
              : loadEnv(mode, userConfig.envDir ? resolve(root, userConfig.envDir) : root, "VITE_");
          const define: Record<string, string> = {};
          if (
            loaded.VITE_PUBLIC_API_BASE === undefined &&
            userConfig.define?.["import.meta.env.VITE_PUBLIC_API_BASE"] === undefined
          ) {
            define["import.meta.env.VITE_PUBLIC_API_BASE"] = JSON.stringify("/api/v1");
          }
          if (
            loaded.VITE_PUBLIC_CONTROLS_BASE === undefined &&
            userConfig.define?.["import.meta.env.VITE_PUBLIC_CONTROLS_BASE"] === undefined
          ) {
            define["import.meta.env.VITE_PUBLIC_CONTROLS_BASE"] = JSON.stringify("/controls");
          }
          return Object.keys(define).length > 0 ? { define } : undefined;
        },
        configResolved(config) {
          const prefixes = Array.isArray(config.envPrefix) ? config.envPrefix : [config.envPrefix ?? "VITE_"];
          if (prefixes.length !== 1 || prefixes[0] !== "VITE_") {
            throw new Error('Invalid envPrefix in production build: only "VITE_" is permitted');
          }
          const mergedEnv: Record<string, string | undefined> = { ...config.env };
          let definedControls: string | undefined;
          const defineEntries: Array<[string, unknown]> = [
            ...Object.entries(config.define ?? {}),
            ...Object.entries(config.environments?.client?.define ?? {}),
          ];
          for (const [key, rawValue] of defineEntries) {
            if (key === "import.meta.env") {
              throw new Error('Disallowed production define: replacing "import.meta.env" is not permitted');
            }
            if (!key.startsWith("import.meta.env.")) continue;
            const envKey = key.slice("import.meta.env.".length);
            if (!allowedProductionViteEnvKeys.has(envKey)) {
              throw new Error(
                `Disallowed production define "${key}": only non-secret public build flags ` +
                  `(${[...allowedProductionViteEnvKeys].join(", ")}) may enter the frontend bundle.`,
              );
            }
            const parsed = parseDefinedString(rawValue);
            if (parsed === undefined) {
              throw new Error(`Invalid production define "${key}": value must be a JSON string literal`);
            }
            if (envKey === "VITE_UI_MODE" || envKey === "VITE_ALLOW_INDEXING") {
              mergedEnv[envKey] = parsed;
            } else if (envKey === "VITE_PUBLIC_CONTROLS_BASE") {
              definedControls = parsed;
            }
          }
          // Vite has resolved envDir, mode-specific files and process overrides.
          // This is the same value used by import.meta.env in the compiled client.
          buildPolicy = validateProductionBuildEnv(mergedEnv);
          if (definedControls !== undefined) {
            buildPolicy = {
              ...buildPolicy,
              controlsBase: definedControls,
              controlsEnabled: definedControls.length > 0,
            };
          }
        },
        transformIndexHtml: {
          order: "pre",
          handler(html) {
            const strippedHtml = html.replace(robotsNoindexTag, "");
            if (buildPolicy.indexingAllowed && robotsNoindexTag.test(strippedHtml)) {
              throw new Error("Failed to strip robots noindex meta tag when VITE_ALLOW_INDEXING=1");
            }
            robotsNoindexTag.lastIndex = 0;
            const tags: Array<{
              tag: string;
              attrs: Record<string, string>;
              injectTo: "head" | "head-prepend";
            }> = [
              {
                tag: "meta",
                attrs: { "http-equiv": "Content-Security-Policy", content: buildPolicy.policy },
                injectTo: "head-prepend",
              },
            ];
            if (!buildPolicy.indexingAllowed) {
              tags.push({
                tag: "meta",
                attrs: { name: "robots", content: "noindex" },
                injectTo: "head",
              });
            }
            return {
              html: strippedHtml,
              tags,
            };
          },
        },
      },
      {
        name: "static-release-assets",
        apply: "build",
        generateBundle() {
          this.addWatchFile(htaccessPath);
          this.addWatchFile(rootPackagePath);
          this.emitFile({
            type: "asset",
            fileName: "version.json",
            source: `${JSON.stringify(buildVersionMetadata(process.env, buildPolicy), null, 2)}\n`,
          });
          this.emitFile({
            type: "asset",
            fileName: ".htaccess",
            source: readFileSync(htaccessPath, "utf8"),
          });
        },
      },
    ],
    preview: { headers: documentHeaders },
    server: { proxy: { "/api/v1": "http://127.0.0.1:3001" } },
  };
});
