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
      // Shared origin-auth secret uploaded via `cf deploy --secrets-file ...` or
      // `npx wrangler secret put EDGE_ORIGIN_SECRET --name pickyour-leaderboard-edge`.
      EDGE_ORIGIN_SECRET: bindings.secret(),
      // Private backend HTTPS origin (for example https://origin-backend.example.net);
      // supplied via deploy environment variable so the Worker fails closed when unset.
      BACKEND_ORIGIN: bindings.text(process.env.BACKEND_ORIGIN ?? ""),
      // Canonical public hostname permitted to invoke this proxy.
      ALLOWED_PUBLIC_HOST: bindings.text("leaderboard.pickyour.ai"),
    },
  },
});
