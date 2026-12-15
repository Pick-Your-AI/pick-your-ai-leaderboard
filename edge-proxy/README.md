# Leaderboard Edge Proxy Worker

Same-origin Cloudflare Worker (`pickyour-leaderboard-edge`) mounted on `pickyour.ai` to route dynamic backend endpoints on `https://leaderboard.pickyour.ai` while GoDaddy cPanel serves static SPA assets.

## Mounted routes

- `leaderboard.pickyour.ai/api/v1*` — public read API and `/api/v1/updates` SSE stream (edge cache bypassed via `cache: "no-store"`; `Cache-Control`, `ETag`, `If-None-Match`, and status codes preserved verbatim; `Accept-Encoding: identity` requested from private backend so edge compression never double-encodes or weakens ETags)
- `leaderboard.pickyour.ai/controls/*` — authenticated contributor/operator controls (`GET`/`POST`, `Cookie`, multiple `Set-Cookie` headers, `Origin`, `X-CSRF-Token`, manual `302` OAuth redirects, forced `Cache-Control: no-store`)
- On every route, a `Location` or `Content-Location` that points at the backend host (in any letter case, with a port, over `http`, or protocol-relative) is rewritten to `https://leaderboard.pickyour.ai`, a forwarded `Set-Cookie` loses any `Domain` attribute, and the backend's `Server`, `Via` and `X-Powered-By` headers are dropped.
- `leaderboard.pickyour.ai/webhooks/github` — signed GitHub webhook intake (`POST`-only, exact path with no query string, `application/json`, no `Content-Encoding`, <= 1 MiB, exact unmodified raw bytes, signature and delivery headers preserved)

## Configuration and secrets

Managed with `.codex/cloudflare-cli/cf` (not Wrangler) via [cloudflare.config.ts](cloudflare.config.ts):

- `workersDev: false` and `previewUrls: false` prevent bypassing `leaderboard.pickyour.ai`.
- `observability.enabled: true`, `observability.traces.enabled: true`, and `observability.redactQueryString: true` enable PII-safe logs and traces.
- `EDGE_ORIGIN_SECRET` and `BACKEND_ORIGIN` are Worker secrets (`bindings.secret()`), uploaded via `cf deploy --secrets-file ...` or `npx wrangler secret put <NAME> --name pickyour-leaderboard-edge`. The Worker injects `X-Edge-Origin-Secret` on upstream requests and fails closed with `503` if either secret is missing or malformed. It cannot tell whether the backend accepts the secret: that check belongs to the backend.

## What the backend must provide

The Worker is only half of the origin contract. It is not a security boundary on its own, and it must not be deployed until the backend half below is live:

- **Origin-secret verification is not in this change.** Nothing in this repository's `main` checks `X-Edge-Origin-Secret` yet. The planned verifier is the backend nginx gate in the hybrid hosting change ([#578](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/pull/578)), which rejects requests without the exact secret with `403` before route matching and strips the header before Node sees it. Until that gate is deployed, any `BACKEND_ORIGIN` reachable from the internet can be called directly, so keep it unreachable from anything except the Worker.
- **`/controls/*` is served by `apps/controls`, not `apps/service`.** `apps/service` registers only `/api/v1/*`. The controls server (`apps/controls/src/server.mjs`) serves `/controls/*` on its own listener, and the backend proxy must route `/controls/` to it. Until then `leaderboard.pickyour.ai/controls/*` returns `404`.
- **Client address.** The Worker sets `X-Forwarded-For` from Cloudflare's `CF-Connecting-IP` and never copies a client-supplied value. The backend should trust that header only from the Worker's path (behind the origin-secret gate), and append its own peer address rather than replace it.

## Local verification

```sh
npm run typecheck
npm test
npm run deploy:dry-run
```
