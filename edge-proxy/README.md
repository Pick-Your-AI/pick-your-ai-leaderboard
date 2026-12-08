# Leaderboard Edge Proxy Worker

Same-origin Cloudflare Worker (`pickyour-leaderboard-edge`) mounted on `pickyour.ai` to route dynamic backend endpoints on `https://leaderboard.pickyour.ai` while GoDaddy cPanel serves static SPA assets.

## Mounted routes

- `leaderboard.pickyour.ai/api/v1*` — public read API and `/api/v1/updates` SSE stream (edge cache bypassed; `Cache-Control`, `ETag`, `If-None-Match`, and status codes preserved verbatim)
- `leaderboard.pickyour.ai/controls/*` — authenticated contributor/operator controls (`Cookie`, multiple `Set-Cookie` headers, `Origin`, `X-CSRF-Token`, manual `302` OAuth redirects, forced `Cache-Control: no-store`)
- `leaderboard.pickyour.ai/webhooks/github` — signed GitHub webhook intake (POST-only, <= 1 MiB, exact unmodified raw bytes, signature and delivery headers preserved)

## Configuration and secrets

Managed with `.codex/cloudflare-cli/cf` (not Wrangler) via [cloudflare.config.ts](cloudflare.config.ts):

- `workersDev: false` and `previewUrls: false` prevent bypassing `leaderboard.pickyour.ai`.
- `observability.enabled: true`, `observability.traces.enabled: true`, and `observability.redactQueryString: true` enable PII-safe logs and traces.
- `EDGE_ORIGIN_SECRET` is a Worker secret injected as `X-Edge-Origin-Secret` on upstream requests so the private backend runtime rejects direct public bypasses.
- `BACKEND_ORIGIN` is supplied at deploy time (`https://<private-backend-origin>`); the Worker fails closed with `503` if either `BACKEND_ORIGIN` or `EDGE_ORIGIN_SECRET` is unset or invalid.

## Local verification

```sh
npm test
npm run deploy:dry-run
```
