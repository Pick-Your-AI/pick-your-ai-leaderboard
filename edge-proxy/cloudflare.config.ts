import { bindings, defineConfig, triggers } from "cf/config";

export default defineConfig({
  worker: {
    name: "pickyour-leaderboard-edge",
    entrypoint: "./src/index.ts",
    compatibilityDate: "2026-12-08",
    compatibilityFlags: ["nodejs_compat"],
    // Keep workers.dev and preview URLs off so traffic only enters via leaderboard.pickyour.ai.
    workersDev: false,
    previewUrls: false,
    triggers: [
      triggers.fetch({
        pattern: "leaderboard.pickyour.ai/api/v1*",
        zone: "pickyour.ai",
      }),
      triggers.fetch({
        pattern: "leaderboard.pickyour.ai/controls/*",
        zone: "pickyour.ai",
      }),
      triggers.fetch({
        pattern: "leaderboard.pickyour.ai/webhooks/github",
        zone: "pickyour.ai",
      }),
    ],
    observability: {
      enabled: true,
      redactQueryString: true,
      logs: {
        enabled: true,
        headSamplingRate: 1,
      },
      traces: {
        enabled: true,
        headSamplingRate: 0.1,
      },
    },
    env: {
      // Secrets uploaded via `cf deploy --secrets-file ...` or `npx wrangler secret put ...`.
      // Keeping BACKEND_ORIGIN as a secret prevents routine deploys from clearing it to ""
      // and keeps the private backend hostname out of plaintext build manifests.
      EDGE_ORIGIN_SECRET: bindings.secret(),
      BACKEND_ORIGIN: bindings.secret(),
      // Canonical public hostname permitted to invoke this proxy.
      ALLOWED_PUBLIC_HOST: bindings.text("leaderboard.pickyour.ai"),
    },
  },
});
