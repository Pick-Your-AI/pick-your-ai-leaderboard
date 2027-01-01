// Same-origin Cloudflare edge proxy Worker for https://leaderboard.pickyour.ai.
// Static frontend files are served from GoDaddy; this Worker is mounted only on:
//   - leaderboard.pickyour.ai/api/v1*
//   - leaderboard.pickyour.ai/controls/*
//   - leaderboard.pickyour.ai/webhooks/github
// It forwards matched traffic to the private backend runtime (BACKEND_ORIGIN) with
// a shared origin-authentication header (X-Edge-Origin-Secret) while preserving raw
// GitHub webhook bytes, OAuth 302 redirects, __Host-* cookies, SSE streaming, and
// ETag / Cache-Control semantics without edge-caching dynamic API responses.

export const EDGE_ORIGIN_AUTH_HEADER = "x-edge-origin-secret";
export const DEFAULT_ALLOWED_PUBLIC_HOST = "leaderboard.pickyour.ai";
export const WEBHOOK_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
export const CONTROLS_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
export const UPSTREAM_TIMEOUT_MS = 30_000;
const MAX_LOG_PATH_LENGTH = 256;

export type RouteClass = "api" | "sse" | "controls" | "webhook";

export interface EdgeProxyEnv {
  BACKEND_ORIGIN?: string;
  EDGE_ORIGIN_SECRET?: string;
  ALLOWED_PUBLIC_HOST?: string;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface LogRecord {
  service: "pickyour-leaderboard-edge";
  event: string;
  route?: RouteClass | "unmatched";
  method: string;
  path: string;
  status: number;
  durationMs?: number;
  error?: string;
}

export interface EdgeProxyOptions {
  fetchImpl?: FetchLike;
  log?: (level: "info" | "error", record: LogRecord) => void;
  upstreamTimeoutMs?: number;
}

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-encoding",
]);

const API_REQUEST_HEADERS = ["accept", "if-none-match", "if-modified-since", "user-agent"] as const;

const SSE_REQUEST_HEADERS = ["accept", "last-event-id", "cache-control", "user-agent"] as const;

const CONTROLS_REQUEST_HEADERS = [
  "cookie",
  "origin",
  "x-csrf-token",
  "content-type",
  "accept",
  "accept-language",
  "referer",
  "sec-fetch-site",
  "sec-fetch-mode",
  "sec-fetch-dest",
  "user-agent",
] as const;

const WEBHOOK_REQUEST_HEADERS = [
  "x-github-delivery",
  "x-github-event",
  "x-hub-signature-256",
  "x-github-hook-id",
  "x-github-hook-installation-target-id",
  "x-github-hook-installation-target-type",
  "content-type",
  "user-agent",
  "accept",
] as const;

const CONTROLS_METHODS = new Set(["GET", "POST"]);
const API_METHODS = new Set(["GET", "HEAD"]);

const DOT_SEGMENT_RE = /(^|\/)(?:\.|%2e){1,2}(?:\/|$)/i;
const UNSAFE_PATH_RE = /\/\/|%2f|%5c|\\|%25|%0[0-9a-f]|%1[0-9a-f]|%7f|[\u0000-\u001f\u007f]/i;
const WEBHOOK_CONTENT_TYPE_RE = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;
const DNS_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const IPV6_LITERAL_RE = /^[0-9a-f:.]{2,45}$/i;

class ProxyHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly allow?: string;

  constructor(status: number, code: string, allow?: string) {
    super(code);
    this.status = status;
    this.code = code;
    this.allow = allow;
  }
}

function defaultLog(level: "info" | "error", record: LogRecord): void {
  const line = JSON.stringify(record);
  if (level === "error") console.error(line);
  else console.log(line);
}

function jsonError(status: number, code: string, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: code }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    },
  });
}

function extractRawPath(rawUrl: string): string {
  const schemeEnd = rawUrl.indexOf("://");
  const afterScheme = schemeEnd >= 0 ? rawUrl.slice(schemeEnd + 3) : rawUrl;
  const pathStart = afterScheme.indexOf("/");
  if (pathStart < 0) return "/";
  const pathAndTail = afterScheme.slice(pathStart);
  const cut = pathAndTail.search(/[?#]/);
  return cut >= 0 ? pathAndTail.slice(0, cut) : pathAndTail;
}

function assertSafePath(rawPath: string, pathname: string): void {
  if (
    UNSAFE_PATH_RE.test(rawPath) ||
    UNSAFE_PATH_RE.test(pathname) ||
    DOT_SEGMENT_RE.test(rawPath) ||
    DOT_SEGMENT_RE.test(pathname)
  ) {
    throw new ProxyHttpError(400, "invalid_route_path");
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    throw new ProxyHttpError(400, "invalid_route_path");
  }
  if (UNSAFE_PATH_RE.test(decoded) || DOT_SEGMENT_RE.test(decoded)) {
    throw new ProxyHttpError(400, "invalid_route_path");
  }
}

export function classifyRoute(pathname: string): RouteClass | null {
  if (pathname === "/webhooks/github") return "webhook";
  if (pathname === "/api/v1/updates") return "sse";
  if (pathname === "/api/v1" || pathname.startsWith("/api/v1/")) return "api";
  if (pathname.startsWith("/controls/")) return "controls";
  return null;
}

function parseBackendOrigin(raw: string | undefined, allowedHost: string): URL {
  const value = (raw ?? "").trim();
  if (!value) throw new ProxyHttpError(503, "edge_proxy_misconfigured");
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ProxyHttpError(503, "edge_proxy_misconfigured");
  }
  const hostname = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    !DNS_HOST_RE.test(hostname) ||
    IPV4_LITERAL_RE.test(hostname) ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === allowedHost ||
    hostname === `www.${allowedHost}`
  ) {
    throw new ProxyHttpError(503, "edge_proxy_misconfigured");
  }
  return new URL(parsed.origin);
}

function parseOriginSecret(raw: string | undefined): string {
  const secret = (raw ?? "").trim();
  if (!secret || /[\r\n\u0000-\u001f\u007f]/.test(secret)) {
    throw new ProxyHttpError(503, "edge_proxy_misconfigured");
  }
  return secret;
}

/** True for a bare IPv4 or IPv6 address, the only shapes Cloudflare puts in CF-Connecting-IP. */
export function isIpLiteral(value: string): boolean {
  if (IPV4_LITERAL_RE.test(value)) return value.split(".").every((octet) => Number(octet) <= 255);
  return value.includes(":") && IPV6_LITERAL_RE.test(value);
}

function copyAllowedRequestHeaders(
  source: Headers,
  allowedNames: readonly string[],
  allowedHost: string,
  originSecret: string,
): Headers {
  const out = new Headers();
  for (const name of allowedNames) {
    const value = source.get(name);
    if (value !== null) out.set(name, value);
  }
  // Request uncompressed identity bodies from the private backend so Workers never
  // double-compress responses, SSE frames flush unbuffered, and strong ETags stay intact.
  out.set("accept-encoding", "identity");
  // Always overwrite origin-authentication and forwarding headers so clients cannot spoof them.
  out.set(EDGE_ORIGIN_AUTH_HEADER, originSecret);
  // The backend sees the Worker's egress address, so pass the visitor address on. It comes only
  // from Cloudflare's CF-Connecting-IP; a client-supplied X-Forwarded-For is never copied.
  const clientIp = (source.get("cf-connecting-ip") ?? "").trim();
  if (isIpLiteral(clientIp)) out.set("x-forwarded-for", clientIp);
  out.set("x-edge-proxy", "pickyour-leaderboard-edge");
  out.set("x-forwarded-host", allowedHost);
  out.set("x-forwarded-proto", "https");
  return out;
}

async function readBoundedBytes(request: Request, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const rawLength = request.headers.get("content-length");
  if (rawLength !== null) {
    if (!/^[0-9]+$/.test(rawLength.trim())) {
      throw new ProxyHttpError(400, "invalid_content_length");
    }
    const declared = Number(rawLength.trim());
    if (!Number.isSafeInteger(declared) || declared > maxBytes) {
      throw new ProxyHttpError(413, "body_too_large");
    }
  }

  if (!request.body) return new Uint8Array(new ArrayBuffer(0));

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ProxyHttpError(413, "body_too_large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function getSetCookieHeaders(headers: Headers): string[] {
  const maybeGetSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof maybeGetSetCookie === "function") {
    return maybeGetSetCookie.call(headers);
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

// Upstream headers that only describe the backend server; the public response never repeats them.
const BACKEND_IDENTITY_HEADERS = new Set(["server", "via", "x-powered-by"]);

/**
 * Rewrite a Location/Content-Location that points at the backend host so it never reveals that
 * host. Any spelling that a browser resolves to the backend counts: another letter case, a port,
 * plain http, or a protocol-relative "//host" or "/\\host" form. Returns null when the value
 * cannot be parsed but still names the backend host, so the caller drops the header.
 */
export function sanitizeLocationHeader(location: string, backendOrigin: URL, allowedHost: string): string | null {
  const normalizeHost = (hostname: string) => hostname.toLowerCase().replace(/\.+$/, "");
  const backendHost = normalizeHost(backendOrigin.hostname);
  let resolved: URL;
  try {
    resolved = new URL(location, backendOrigin);
  } catch {
    return location.toLowerCase().includes(backendHost) ? null : location;
  }
  // "host." resolves to the same server as "host", so trailing dots do not hide it.
  if (normalizeHost(resolved.hostname) !== backendHost) {
    return location;
  }
  // A relative reference ("/account", "next?x=1") already stays on whatever host the visitor used.
  const trimmed = location.replace(/^[\u0000-\u0020]+/, "");
  if (!/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^[/\\]{2}/.test(trimmed)) {
    return location;
  }
  return `https://${allowedHost}${resolved.pathname}${resolved.search}${resolved.hash}`;
}

/** Drop any Domain attribute so a forwarded cookie is scoped to the public host only. */
export function stripCookieDomain(cookieHeader: string): string {
  return cookieHeader
    .split(";")
    .filter((part, index) => index === 0 || !/^\s*domain\s*=/i.test(part))
    .join(";");
}

function buildResponseHeaders(
  upstreamHeaders: Headers,
  route: RouteClass,
  method: string,
  backendOrigin: URL,
  allowedHost: string,
): Headers {
  const connectionTokens = new Set(
    (upstreamHeaders.get("connection") ?? "")
      .split(",")
      .map((token) => token.trim().toLowerCase())
      .filter(Boolean),
  );

  const out = new Headers();
  for (const [key, value] of upstreamHeaders.entries()) {
    const lower = key.toLowerCase();
    if (lower === "set-cookie") continue;
    if (lower === EDGE_ORIGIN_AUTH_HEADER) continue;
    if (lower === "content-length" && method !== "HEAD") continue;
    if (HOP_BY_HOP_HEADERS.has(lower) || connectionTokens.has(lower)) continue;
    if (BACKEND_IDENTITY_HEADERS.has(lower)) continue;
    if (lower === "location" || lower === "content-location") {
      const sanitized = sanitizeLocationHeader(value, backendOrigin, allowedHost);
      if (sanitized !== null) out.set(lower, sanitized);
      continue;
    }
    out.append(key, value);
  }

  if (route === "controls") {
    for (const cookieHeader of getSetCookieHeaders(upstreamHeaders)) {
      out.append("set-cookie", stripCookieDomain(cookieHeader));
    }
    out.set("cache-control", "no-store");
  } else if (route === "webhook") {
    out.set("cache-control", "no-store");
  } else if (route === "sse") {
    out.set("cache-control", "no-store");
    out.set("x-accel-buffering", "no");
  }

  if (!out.has("x-content-type-options")) {
    out.set("x-content-type-options", "nosniff");
  }
  return out;
}

function hasNullBodyStatus(status: number): boolean {
  return status === 204 || status === 205 || status === 304;
}

export function createEdgeProxy(options: EdgeProxyOptions = {}) {
  const fetchImpl: FetchLike = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const log = options.log ?? defaultLog;
  const upstreamTimeoutMs = options.upstreamTimeoutMs ?? UPSTREAM_TIMEOUT_MS;

  return {
    async fetch(request: Request, env: EdgeProxyEnv): Promise<Response> {
      const started = Date.now();
      let url: URL;
      try {
        url = new URL(request.url);
      } catch {
        return jsonError(400, "invalid_request_url");
      }

      const allowedHost = (env.ALLOWED_PUBLIC_HOST || DEFAULT_ALLOWED_PUBLIC_HOST).trim().toLowerCase();
      const rawPath = extractRawPath(request.url);
      const safePathForLog = url.pathname.slice(0, MAX_LOG_PATH_LENGTH);

      try {
        // Require exact HTTPS default-port host match (reject alternate Cloudflare HTTPS ports like :8443).
        if (url.protocol !== "https:" || url.host.toLowerCase() !== allowedHost) {
          log("info", {
            service: "pickyour-leaderboard-edge",
            event: "route_rejected",
            route: "unmatched",
            method: request.method,
            path: safePathForLog,
            status: 404,
            durationMs: Date.now() - started,
          });
          return jsonError(404, "route_not_found");
        }

        assertSafePath(rawPath, url.pathname);

        const route = classifyRoute(url.pathname);
        if (!route) {
          log("info", {
            service: "pickyour-leaderboard-edge",
            event: "route_rejected",
            route: "unmatched",
            method: request.method,
            path: safePathForLog,
            status: 404,
            durationMs: Date.now() - started,
          });
          return jsonError(404, "route_not_found");
        }

        const method = request.method.toUpperCase();
        if (route === "webhook") {
          if (url.search) {
            throw new ProxyHttpError(404, "route_not_found");
          }
          if (method !== "POST") {
            throw new ProxyHttpError(405, "method_not_allowed", "POST");
          }
          const contentType = request.headers.get("content-type") ?? "";
          if (request.headers.has("content-encoding") || !WEBHOOK_CONTENT_TYPE_RE.test(contentType.trim())) {
            throw new ProxyHttpError(415, "unsupported_encoding");
          }
        } else if (route === "sse" && method !== "GET") {
          throw new ProxyHttpError(405, "method_not_allowed", "GET");
        } else if (route === "api" && !API_METHODS.has(method)) {
          throw new ProxyHttpError(405, "method_not_allowed", "GET, HEAD");
        } else if (route === "controls" && !CONTROLS_METHODS.has(method)) {
          throw new ProxyHttpError(405, "method_not_allowed", "GET, POST");
        }

        const backendOrigin = parseBackendOrigin(env.BACKEND_ORIGIN, allowedHost);
        const originSecret = parseOriginSecret(env.EDGE_ORIGIN_SECRET);

        const targetUrl = new URL(`${url.pathname}${url.search}`, backendOrigin);
        if (targetUrl.origin !== backendOrigin.origin) {
          throw new ProxyHttpError(400, "invalid_route_path");
        }

        let upstreamHeaders: Headers;
        let upstreamBody: Uint8Array<ArrayBuffer> | undefined;

        if (route === "webhook") {
          upstreamHeaders = copyAllowedRequestHeaders(
            request.headers,
            WEBHOOK_REQUEST_HEADERS,
            allowedHost,
            originSecret,
          );
          upstreamBody = await readBoundedBytes(request, WEBHOOK_MAX_BODY_BYTES);
        } else if (route === "controls") {
          upstreamHeaders = copyAllowedRequestHeaders(
            request.headers,
            CONTROLS_REQUEST_HEADERS,
            allowedHost,
            originSecret,
          );
          if (method === "POST") {
            const bytes = await readBoundedBytes(request, CONTROLS_MAX_BODY_BYTES);
            if (request.body !== null || bytes.byteLength > 0) {
              upstreamBody = bytes;
            }
          }
        } else if (route === "sse") {
          upstreamHeaders = copyAllowedRequestHeaders(request.headers, SSE_REQUEST_HEADERS, allowedHost, originSecret);
          if (!upstreamHeaders.has("accept")) {
            upstreamHeaders.set("accept", "text/event-stream");
          }
        } else {
          upstreamHeaders = copyAllowedRequestHeaders(request.headers, API_REQUEST_HEADERS, allowedHost, originSecret);
        }

        const upstreamInit: RequestInit = {
          method,
          headers: upstreamHeaders,
          redirect: "manual",
          cache: "no-store",
        };
        if (route !== "sse" && typeof AbortSignal?.timeout === "function") {
          upstreamInit.signal = AbortSignal.timeout(upstreamTimeoutMs);
        }
        if (upstreamBody !== undefined) {
          upstreamInit.body = upstreamBody;
        }

        let upstream: Response;
        try {
          upstream = await fetchImpl(targetUrl.href, upstreamInit);
        } catch (error) {
          const isTimeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
          const status = isTimeout ? 504 : 502;
          const code = isTimeout ? "backend_timeout" : "backend_unavailable";
          log("error", {
            service: "pickyour-leaderboard-edge",
            event: "upstream_fetch_failed",
            route,
            method,
            path: safePathForLog,
            status,
            durationMs: Date.now() - started,
            error: error instanceof Error ? error.name : "FetchError",
          });
          return jsonError(status, code);
        }

        if (upstream.status < 200 || upstream.status > 599) {
          await upstream.body?.cancel().catch(() => {});
          log("error", {
            service: "pickyour-leaderboard-edge",
            event: "invalid_upstream_status",
            route,
            method,
            path: safePathForLog,
            status: 502,
            durationMs: Date.now() - started,
          });
          return jsonError(502, "invalid_upstream_response");
        }

        const responseHeaders = buildResponseHeaders(upstream.headers, route, method, backendOrigin, allowedHost);
        const dropBody = method === "HEAD" || hasNullBodyStatus(upstream.status);
        if (dropBody) {
          void upstream.body?.cancel().catch(() => {});
        }
        const responseBody = dropBody ? null : upstream.body;

        log("info", {
          service: "pickyour-leaderboard-edge",
          event: "proxy_completed",
          route,
          method,
          path: safePathForLog,
          status: upstream.status,
          durationMs: Date.now() - started,
        });

        return new Response(responseBody, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers: responseHeaders,
        });
      } catch (error) {
        if (error instanceof ProxyHttpError) {
          log(error.status >= 500 ? "error" : "info", {
            service: "pickyour-leaderboard-edge",
            event: "request_rejected",
            route: classifyRoute(url.pathname) ?? "unmatched",
            method: request.method,
            path: safePathForLog,
            status: error.status,
            durationMs: Date.now() - started,
            error: error.code,
          });
          return jsonError(error.status, error.code, error.allow ? { allow: error.allow } : {});
        }
        log("error", {
          service: "pickyour-leaderboard-edge",
          event: "unhandled_error",
          route: classifyRoute(url.pathname) ?? "unmatched",
          method: request.method,
          path: safePathForLog,
          status: 500,
          durationMs: Date.now() - started,
          error: error instanceof Error ? error.name : "Error",
        });
        return jsonError(500, "internal_error");
      }
    },
  };
}

export default createEdgeProxy();
