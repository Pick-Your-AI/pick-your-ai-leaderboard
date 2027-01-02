import { test as base } from "@playwright/test";
import { configuredBuild } from "./configured-builds.ts";

// Register a separate worker fixture for each suite. This lets Playwright
// release that suite's workers and test state before the next one, while
// both suites still read the same compiled files.
export function configuredTest() {
  return base.extend<{}, { configuredApp: string }>({
    configuredApp: [
      async ({}, use) => {
        await use(await configuredBuild("/controls", undefined));
      },
      { scope: "worker" },
    ],
  });
}
