# Browser journeys

Use the repository's Node 24 and npm versions. From the repository root, run
`npm ci`, `npx --no-install playwright install chromium` and `npm run build`
before the browser tests. Use the machine's CI wrapper where required.

Run `npm run test:browser` for the full suite with the default two workers.
On a memory-constrained machine, use one worker for a focused run. For
example, check the three journeys that share configured builds.

```sh
npm run test:browser -- --workers=1 correction-entry.spec.ts editorial-rotation.spec.ts overview-discovery.spec.ts
```

You can also request the full suite with `npm run test:browser -- --workers=1`.
The same tests run serially under the same **900-second suite deadline**.
A single worker can exceed that deadline, especially during responsive
accessibility checks. A timeout fails the run even if every completed test
passed. Check the report for any tests that did not run.

Playwright starts a local preview and records evidence in
`test-results/browser` and `playwright-report`. To run concurrently in the
same checkout, finish the shared workspace build first, then give each
additional invocation a distinct free loopback port from 1024 to 65535.
The default is 4187. For example, the following run writes evidence to
`test-results/browser-4188` and `test-results/playwright-report-4188` while
preserving the default reports.

```sh
PYAI_BROWSER_PORT=4188 npm run test:browser -- --workers=1 correction-entry.spec.ts
```

The correction, editorial rotation and overview specs share compiled files
only. The first request for each combination of public API and controls
overrides builds a fresh app in a private directory for that invocation.
Workers read it after the complete output is published. Teardown removes
successful and partial builds. If a suite timeout skips teardown, the runner
also cleans up at process exit. Unrelated filtered runs need no extra Vite
builds. Each case sets up its own browser context, routes and storage.
