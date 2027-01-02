import { defineConfig } from "@playwright/test";
import { browserEndpoint } from "./browser/endpoint.ts";

const { port, baseURL, outputDir, reportDir } = browserEndpoint();

export default defineConfig({
  testDir: "./browser",
  globalSetup: "./browser/configured-builds.ts",
  outputDir,
  timeout: 45_000,
  globalTimeout: 900_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  workers: 2,
  reporter: [["list"], ["html", { outputFolder: reportDir, open: "never" }]],
  use: {
    baseURL,
    browserName: "chromium",
    actionTimeout: 10_000,
    trace: process.env.CI ? "retain-on-failure" : "off",
    screenshot: "only-on-failure",
    storageState: {
      cookies: [],
      origins: [{ origin: baseURL, localStorage: [{ name: "pyai.ui.mode", value: "prototype" }] }],
    },
  },
  webServer: {
    command: `npm run preview --workspace @pick-your-ai/web -- --host 127.0.0.1 --port ${port} --strictPort`,
    url: baseURL,
    reuseExistingServer: false,
    cwd: "../..",
  },
});
