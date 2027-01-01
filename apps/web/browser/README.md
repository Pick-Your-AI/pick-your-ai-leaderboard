# Browser journeys

Use the repository's Node 24 and npm versions. From the repository root, run
`npm ci`, `npx --no-install playwright install chromium` and `npm run build`
before the browser tests. Use the machine's CI wrapper where required.

Run `npm run test:browser` for the default two workers. For a smaller peak
on a memory-constrained machine, run the same suite with one worker.

```sh
npm run test:browser -- --workers=1
```

Playwright still discovers the same tests, starts the preview, and records
per-case evidence in `test-results/browser` and `playwright-report`. The
900-second suite timeout still applies, so allow for less parallelism.

To run concurrently in the same checkout, finish the shared workspace build
first, then give each additional invocation a distinct free loopback port
from 1024 to 65535. The default is 4187. For example, the following run
writes evidence to `test-results/browser-4188` and
`test-results/playwright-report-4188` while preserving the default reports.

```sh
PYAI_BROWSER_PORT=4188 npm run test:browser -- --workers=1
```

The correction, editorial rotation and overview specs share compiled files
only. The first request for each combination of public API and controls
overrides builds a fresh app in a private directory for that invocation.
Workers read it after the complete output is published. The run's teardown
removes successful and partial builds. Unrelated filtered runs need no extra
Vite builds. Each case sets up its own browser context, routes and storage.

To check just those journeys, use the same command with either worker count.

```sh
npm run test:browser -- --workers=1 correction-entry.spec.ts editorial-rotation.spec.ts overview-discovery.spec.ts
```
