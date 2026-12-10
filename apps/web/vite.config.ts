import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { documentPolicy, documentPolicyForApiBase, documentHeaders } from "./security-policy.ts";

const repoRoot = resolve(import.meta.dirname, "../..");
const htaccessPath = resolve(repoRoot, "deploy/.htaccess");
const rootPackagePath = resolve(repoRoot, "package.json");

const hex40 = /^[0-9a-f]{40}$/;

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
    return (env.GITHUB_SHA || "").trim() || "unknown";
  }
}

function resolveBuiltAt(env: NodeJS.ProcessEnv): string {
  const epoch = (env.SOURCE_DATE_EPOCH || "").trim();
  if (epoch) {
    if (!/^[0-9]+$/.test(epoch)) {
      throw new Error(`Invalid SOURCE_DATE_EPOCH: "${epoch}"`);
    }
    return new Date(Number(epoch) * 1000).toISOString();
  }
  return new Date().toISOString();
}

function buildVersionMetadata(env: NodeJS.ProcessEnv) {
  const pkg = JSON.parse(readFileSync(rootPackagePath, "utf8")) as { version?: string };
  return {
    app: "pick-your-ai-leaderboard",
    commit: resolveCommit(env),
    builtAt: resolveBuiltAt(env),
    version: pkg.version ?? "0.1.0",
  };
}

export default defineConfig(() => {
  let policy = documentPolicy;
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
        configResolved(config) {
          // Vite has resolved envDir, mode-specific files and process overrides.
          // This is the same value used by import.meta.env in the compiled client.
          policy = documentPolicyForApiBase(config.env.VITE_PUBLIC_API_BASE);
        },
        transformIndexHtml: {
          order: "pre",
          handler() {
            return [
              {
                tag: "meta",
                attrs: { "http-equiv": "Content-Security-Policy", content: policy },
                injectTo: "head-prepend",
              },
            ];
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
            source: `${JSON.stringify(buildVersionMetadata(process.env), null, 2)}\n`,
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
