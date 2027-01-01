import assert from "node:assert/strict";

/** Keep each concurrently selected preview and its reports separate. */
export function browserEndpoint(value = process.env.PYAI_BROWSER_PORT ?? "4187") {
  const port = Number(value);
  assert(
    /^[1-9][0-9]{3,4}$/.test(value) && port >= 1024 && port <= 65535,
    "PYAI_BROWSER_PORT must be a decimal port from 1024 to 65535",
  );
  return {
    port,
    baseURL: `http://127.0.0.1:${port}`,
    outputDir: port === 4187 ? "../../test-results/browser" : `../../test-results/browser-${port}`,
    reportDir: port === 4187 ? "../../playwright-report" : `../../test-results/playwright-report-${port}`,
  };
}
