# Leaderboard Edge Proxy Worker

Same-origin Cloudflare Worker (`pickyour-leaderboard-edge`) mounted on `pickyour.ai` to route dynamic backend endpoints on `https://leaderboard.pickyour.ai` while GoDaddy cPanel serves static SPA assets.

## Mounted routes

- `leaderboard.pickyour.ai/api/v1*` — public read API and `/api/v1/updates` SSE stream (edge cache bypassed via `cache: "no-store"`; `Cache-Control`, `ETag`, `If-None-Match`, and status codes preserved verbatim; `Accept-Encoding: identity` requested from private backend so edge compression never double-encodes or weakens ETags)
- `leaderboard.pickyour.ai/controls/*` — authenticated contributor/operator controls (`GET`/`POST`, `Cookie`, multiple `Set-Cookie` headers, `Origin`, `X-CSRF-Token`, manual `302` OAuth redirects, forced `Cache-Control: no-store`)
- `leaderboard.pickyour.ai/webhooks/github` — signed GitHub webhook intake (`POST`-only, exact path with no query string, `application/json`, no `Content-Encoding`, <= 1 MiB, exact unmodified raw bytes, signature and delivery headers preserved)

## Configuration and secrets

Managed with `.codex/cloudflare-cli/cf` (not Wrangler) via [cloudflare.config.ts](cloudflare.config.ts):

- `workersDev: false` and `previewUrls: false` prevent bypassing `leaderboard.pickyour.ai`.
- `observability.enabled: true`, `observability.traces.enabled: true`, and `observability.redactQueryString: true` enable PII-safe logs and traces.
- `EDGE_ORIGIN_SECRET` and `BACKEND_ORIGIN` are Worker secrets (`bindings.secret()`), uploaded via `cf deploy --secrets-file ...` or `npx wrangler secret put <NAME> --name pickyour-leaderboard-edge`. The Worker injects `X-Edge-Origin-Secret` on upstream requests and fails closed with `503` if either secret is missing or invalid.

## Local verification

```sh
npm run typecheck
npm test
npm run deploy:dry-run
```
