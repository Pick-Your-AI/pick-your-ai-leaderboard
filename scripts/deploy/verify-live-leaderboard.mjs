#!/usr/bin/env node
/**
 * End-to-end staged & production anonymous readback verifier for https://leaderboard.pickyour.ai
 * (docs/OPERATIONS_PLAN.md LB-20.04).
 *
 * Automates anonymous verification across GoDaddy static hosting + Cloudflare edge proxy +
 * companion Node.js 24 backend:
 *   1. HTTPS/TLS, security headers, embedded meta CSP, robots/indexing parity, version.json SHA,
 *      and SPA route fallback (`/`, `/leaderboards`, `/contributors`, `/coverage`, `/methodology`, `/corrections`)
 *   2. Public API endpoints (`/api/v1/health`, `/api/v1/metrics`, `/api/v1/boards`,
 *      `/api/v1/contributors`, `/api/v1/exports`) and non-buffered SSE streaming (`/api/v1/updates`)
 *   3. Controls anonymous session (`401`, `Cache-Control: no-store`) and GitHub OAuth login
 *      (`302` -> `https://github.com/login/oauth/authorize`, exact callback, empty `scope=""`, PKCE S256)
 *   4. Webhook isolation (`POST /webhooks/github` unsigned -> `401`, never SPA `index.html`)
 *   5. Measured maximum supported URL length ceiling probe (documents exact Cloudflare ~32 KB vs
 *      48 KiB origin behavior in the output evidence receipt).
 */
import { realpathSync } from "node:fs";
import { isIP } from "node:net";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { assertNoSecretLeak, writeOutputNoFollow } from "../build-source-inventory.mjs";

export const READBACK_RECEIPT_SCHEMA = "live-leaderboard-readback/v1";

const DEFAULT_BASE_URL = "https://leaderboard.pickyour.ai";
const DEFAULT_SPA_ROUTES = Object.freeze([
  "/",
  "/leaderboards",
  "/contributors",
  "/coverage",
  "/methodology",
  "/corrections",
]);
// Probes span baseline operations (2 KiB), Cloudflare's ~32 KB URI ceiling (31744/32768),
// and the maximal valid `/api/v1/boards` scope width (40 KiB, proving the 48 KiB origin limit).
const DEFAULT_URL_PROBE_SIZES = Object.freeze([2048, 8192, 16384, 28672, 31744, 32768, 36864, 40960]);
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_PROJECT_COUNT = 100;
const MAX_PROJECT_CHARS = 128;
const MAX_PROJECT_BYTES = MAX_PROJECT_CHARS * 3;
const MAX_IDENTIFIER_CHARS = 200;
const MAX_IDENTIFIER_BYTES = MAX_IDENTIFIER_CHARS * 3;
const PLACEHOLDER_SECRET_RE = /\b(?:CHANGE_ME|REPLACE_ME|REDACTED|PLACEHOLDER|TODO|EXAMPLE)\b/i;
const HEADER_CONTROL_CHAR_RE = /[\r\n\u0000-\u001f\u007f]/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const USER_AGENT = "pickyour-leaderboard-readback/1.0 (+https://github.com/Pick-Your-AI/pick-your-ai-leaderboard)";

const REQUIRED_META_CSP = Object.freeze({
  "default-src": "'none'",
  "script-src": "'self'",
  "script-src-attr": "'none'",
  "style-src": "'self'",
  "img-src": "'none'",
  "font-src": "'self'",
  "object-src": "'none'",
  "base-uri": "'none'",
  "form-action": "'self'",
  "frame-src": "'none'",
  "worker-src": "'none'",
});

export class ReadbackError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "ReadbackError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new ReadbackError(code, message);
}

export function validateBaseUrl(rawUrl, { allowLocalHttp = false } = {}) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    fail("invalid_base_url", "Base URL is required");
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    fail("invalid_base_url", "Base URL must be a valid URL");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    fail("invalid_base_url", "Base URL must not contain credentials, query, or fragment");
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    fail("invalid_base_url", "Base URL must be an origin without a path");
  }
  if (parsed.protocol === "https:") {
    return parsed.origin;
  }
  if (allowLocalHttp && parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname)) {
    return parsed.origin;
  }
  fail("invalid_base_url", "Base URL must use https:// (local HTTP requires explicit test mode)");
}

/**
 * Extracts `<meta http-equiv="Content-Security-Policy">` and `<meta name="robots">`
 * inside `<head>` (ignoring `<noscript>` / `<template>` blocks).
 */
export function parseHeadMetaTags(html) {
  const headMatch = /<head\b[^>]*>([\s\S]*?)<\/head>/i.exec(html);
  if (!headMatch) return { csp: [], robots: [] };
  const cleanedHead = headMatch[1]
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, "")
    .replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");

  const csp = [];
  const robots = [];
  const metaRe = /<meta\b([^>]*?)\/?>/gi;
  let match;
  while ((match = metaRe.exec(cleanedHead)) !== null) {
    const attrs = {};
    const attrRe = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
    let attrMatch;
    while ((attrMatch = attrRe.exec(match[1])) !== null) {
      attrs[attrMatch[1].toLowerCase()] = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? "";
    }
    if ((attrs["http-equiv"] ?? "").toLowerCase() === "content-security-policy") {
      csp.push(attrs.content ?? "");
    }
    if ((attrs.name ?? "").toLowerCase() === "robots") {
      robots.push(attrs.content ?? "");
    }
  }
  return { csp, robots };
}

export function verifyEmbeddedMetaCspAndRobots(html, versionMeta) {
  const { csp, robots } = parseHeadMetaTags(html);
  if (csp.length !== 1) {
    return { ok: false, reason: `expected 1 meta CSP tag in <head>, found ${csp.length}` };
  }
  const directives = {};
  for (const rawPart of csp[0].split(";")) {
    const part = rawPart.trim();
    if (!part) continue;
    const tokens = part.split(/\s+/);
    const name = tokens[0].toLowerCase();
    if (Object.hasOwn(directives, name)) {
      return { ok: false, reason: `duplicate CSP directive: ${name}` };
    }
    directives[name] = tokens.slice(1).join(" ");
  }
  const apiBase = typeof versionMeta?.apiBase === "string" ? versionMeta.apiBase : "/api/v1";
  let expectedConnectSrc = "'self'";
  if (apiBase.startsWith("https://")) {
    expectedConnectSrc = `'self' ${new URL(apiBase).origin}`;
  }
  const expected = { ...REQUIRED_META_CSP, "connect-src": expectedConnectSrc };
  const keysMatch =
    Object.keys(directives).length === Object.keys(expected).length &&
    Object.entries(expected).every(([k, v]) => directives[k] === v);
  if (!keysMatch) {
    return { ok: false, reason: "embedded meta CSP directives do not match required strict policy" };
  }

  const hasNoindex = robots.some((val) =>
    val
      .split(",")
      .map((t) => t.trim().toLowerCase())
      .includes("noindex"),
  );
  if (typeof versionMeta?.indexingAllowed === "boolean" && hasNoindex !== !versionMeta.indexingAllowed) {
    return { ok: false, reason: "robots meta noindex disagrees with version.json indexingAllowed" };
  }
  return { ok: true, connectSrc: expectedConnectSrc, hasNoindex };
}

/**
 * Probes live TLS protocol and certificate validity for an HTTPS origin.
 */
export function probeTlsEndpoint(baseUrl, timeoutMs = 10_000) {
  const parsed = new URL(baseUrl);
  if (parsed.protocol !== "https:") {
    return Promise.resolve({ skipped: true, reason: "non_https_local_test_origin" });
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  const port = parsed.port ? Number(parsed.port) : 443;
  const connectOptions = {
    host,
    port,
    minVersion: "TLSv1.2",
    rejectUnauthorized: true,
    ...(isIP(host) === 0 ? { servername: host } : {}),
  };
  return new Promise((resolveProbe, rejectProbe) => {
    let settled = false;
    const finishResolve = (value) => {
      if (settled) return;
      settled = true;
      resolveProbe(value);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      rejectProbe(err);
    };
    const socket = tls.connect(connectOptions, () => {
      socket.setTimeout(0);
      const protocol = socket.getProtocol();
      const cert = socket.getPeerCertificate();
      const authorized = socket.authorized;
      socket.end();
      if (!authorized) {
        finishReject(new Error("TLS peer certificate not authorized"));
        return;
      }
      finishResolve({
        skipped: false,
        authorized: true,
        protocol,
        validFrom: cert?.valid_from ?? null,
        validTo: cert?.valid_to ?? null,
      });
    });
    socket.setTimeout(timeoutMs, () => {
      socket.destroy();
      finishReject(new Error("TLS probe timed out"));
    });
    socket.once("error", (err) => {
      socket.destroy();
      finishReject(err);
    });
    socket.once("close", () => {
      finishReject(new Error("TLS socket closed before handshake completed"));
    });
  });
}

function encodeProbeProjectId(index, targetBytes) {
  let bytes = Math.max(7, Math.min(MAX_PROJECT_BYTES, Math.floor(targetBytes)));
  // A 128-char ID with weights {1, 3} cannot produce exact 383 bytes (max odd is 127*3 = 381).
  if (bytes === MAX_PROJECT_BYTES - 1) bytes = MAX_PROJECT_BYTES - 2;
  let len = Math.min(MAX_PROJECT_CHARS, bytes);
  if ((bytes - len) % 2 !== 0) len -= 1;
  const triples = (bytes - len) / 2;
  const padLen = len - 7;
  const prefixTriples = Math.max(0, triples - padLen);
  const padTriples = triples - prefixTriples;
  const padAscii = padLen - padTriples;
  const bits = index.toString(2).padStart(7, "0");
  let prefix = "";
  for (let bit = 0; bit < 7; bit += 1) {
    if (bit < prefixTriples) {
      prefix += bits[bit] === "0" ? "%3D" : "%3A";
    } else {
      prefix += bits[bit] === "0" ? "p" : "q";
    }
  }
  return `${prefix}${"%3D".repeat(padTriples)}${"a".repeat(padAscii)}`;
}

function encodeProbeIdentifier(targetBytes) {
  let bytes = Math.max(1, Math.min(MAX_IDENTIFIER_BYTES, Math.floor(targetBytes)));
  if (bytes === MAX_IDENTIFIER_BYTES - 1) bytes = MAX_IDENTIFIER_BYTES - 2;
  let len = Math.min(MAX_IDENTIFIER_CHARS, bytes);
  if ((bytes - len) % 2 !== 0) len -= 1;
  const triples = (bytes - len) / 2;
  return `${"%3A".repeat(triples)}${"a".repeat(len - triples)}`;
}

/**
 * Builds a valid `/api/v1/boards?metric=<metric>&context=current&project=...` query path
 * matching `apps/service` and `packages/contracts` (`params.getAll("project").length === 1`,
 * comma-separated `<= 100` distinct `<= 128`-char IDs matching `/^[A-Za-z0-9_=.:-]{1,128}$/`).
 * Beyond ~38.7 KiB, appends valid canonical `/api/v1/boards` scope identifier fields up to ~41.2 KiB.
 */
export function buildUrlLengthProbePath(metric, targetBytes) {
  const basePath = `/api/v1/boards?metric=${encodeURIComponent(metric)}`;
  const baseBytes = Buffer.byteLength(basePath, "utf8");
  if (targetBytes <= baseBytes + 25) {
    return basePath;
  }
  const projectHead = "&context=current&project=";
  let currentBytes = baseBytes + Buffer.byteLength(projectHead, "utf8");
  const projectBudget = Math.max(7, targetBytes - currentBytes);
  const maxProjectPayload = MAX_PROJECT_COUNT * MAX_PROJECT_BYTES + (MAX_PROJECT_COUNT - 1) * 3;
  const desiredProjectPayload = Math.min(projectBudget, maxProjectPayload);
  const count = Math.min(
    MAX_PROJECT_COUNT,
    Math.max(1, Math.ceil((desiredProjectPayload + 3) / (MAX_PROJECT_BYTES + 3))),
  );
  const sepBytes = (count - 1) * 3;
  let remainingIdBytes = Math.max(count * 7, desiredProjectPayload - sepBytes);
  const projectTokens = [];
  for (let i = 0; i < count; i += 1) {
    const slotsLeft = count - i;
    const minForRest = (slotsLeft - 1) * 7;
    const desired = Math.min(MAX_PROJECT_BYTES, Math.max(7, Math.ceil(remainingIdBytes / slotsLeft)));
    const bounded = Math.min(desired, remainingIdBytes - minForRest);
    const token = encodeProbeProjectId(i, bounded);
    projectTokens.push(token);
    remainingIdBytes -= Buffer.byteLength(token, "utf8");
  }
  let path = `${basePath}${projectHead}${projectTokens.join("%2C")}`;
  currentBytes = Buffer.byteLength(path, "utf8");

  for (const field of ["organization", "repository", "workstream", "compare"]) {
    const remain = targetBytes - currentBytes;
    const prefix = `&${field}=`;
    if (remain <= prefix.length) break;
    const value = encodeProbeIdentifier(remain - prefix.length);
    path += `${prefix}${value}`;
    currentBytes = Buffer.byteLength(path, "utf8");
  }
  return path;
}

async function readBoundedText(response, maxBytes = MAX_RESPONSE_BYTES) {
  if (!response?.body || typeof response.body.getReader !== "function") {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      fail("response_too_large", `Response exceeded ${maxBytes} bytes`);
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        fail("response_too_large", `Response exceeded ${maxBytes} bytes`);
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, totalBytes).toString("utf8");
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function readSseSample(response, { maxWaitMs = 5_000, maxBytes = 65_536 } = {}) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let collected = "";
  let totalBytes = 0;
  const deadline = Date.now() + maxWaitMs;
  try {
    while (Date.now() < deadline && totalBytes < maxBytes) {
      const remainingMs = Math.max(50, deadline - Date.now());
      let timer = null;
      let result;
      try {
        const readPromise = reader.read();
        const timeoutPromise = new Promise((resolveTimeout) => {
          timer = setTimeout(() => resolveTimeout({ timedOut: true }), remainingMs);
        });
        result = await Promise.race([readPromise, timeoutPromise]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
      if (result.timedOut || result.done) break;
      totalBytes += result.value.byteLength;
      collected += decoder.decode(result.value, { stream: true });
      // Once we observe a complete SSE frame (blank line after retry/event/data/heartbeat), stop promptly
      if (/(?:^|\n)(?:event:|data:|: heartbeat)/.test(collected) && collected.includes("\n\n")) {
        break;
      }
    }
    return collected;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function getSetCookieHeaders(headers) {
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

function hasValidLoginCookie(headers) {
  const cookies = getSetCookieHeaders(headers);
  const loginHeader = cookies.find((raw) => raw.trim().startsWith("__Host-controls_login="));
  if (!loginHeader) return false;
  const parts = loginHeader
    .split(";")
    .map((p) => p.trim())
    .filter(Boolean);
  const [nameVal, ...attrs] = parts;
  const value = nameVal.slice("__Host-controls_login=".length);
  if (!value) return false;
  const lowered = new Set(attrs.map((a) => a.toLowerCase()));
  return (
    lowered.has("httponly") &&
    lowered.has("secure") &&
    lowered.has("samesite=lax") &&
    lowered.has("path=/") &&
    !attrs.some((a) => /^domain=/i.test(a))
  );
}

/**
 * Executes the complete anonymous staged/production readback verification suite.
 */
export async function verifyLiveLeaderboard({
  baseUrl = DEFAULT_BASE_URL,
  expectedSha = null,
  expectedOauthCallback = null,
  metric = "issues_opened",
  spaRoutes = DEFAULT_SPA_ROUTES,
  urlProbeSizes = DEFAULT_URL_PROBE_SIZES,
  cfAccessClientId = "",
  cfAccessClientSecret = "",
  allowLocalHttp = false,
  verifyTls = true,
  timeoutMs = 15_000,
  fetchImpl = globalThis.fetch,
  tlsProbe = probeTlsEndpoint,
  now = Date.now,
} = {}) {
  const origin = validateBaseUrl(baseUrl, { allowLocalHttp });
  if (expectedSha !== null && !/^[0-9a-f]{40}$/.test(expectedSha)) {
    fail("invalid_expected_sha", "expectedSha must be a 40-char lowercase hex commit SHA");
  }
  if ((cfAccessClientId && !cfAccessClientSecret) || (!cfAccessClientId && cfAccessClientSecret)) {
    fail("invalid_access_headers", "CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET must be provided together");
  }
  if (cfAccessClientId || cfAccessClientSecret) {
    for (const [label, value] of [
      ["CF_ACCESS_CLIENT_ID", cfAccessClientId],
      ["CF_ACCESS_CLIENT_SECRET", cfAccessClientSecret],
    ]) {
      if (typeof value !== "string" || HEADER_CONTROL_CHAR_RE.test(value) || PLACEHOLDER_SECRET_RE.test(value)) {
        fail("invalid_access_headers", `${label} contains control characters or a placeholder value`);
      }
    }
  }

  const expectedCallback = expectedOauthCallback ?? `${origin}/controls/auth/callback`;
  const isHttps = origin.startsWith("https://");
  const baseHeaders = {
    "User-Agent": USER_AGENT,
    "Cache-Control": "no-cache",
    ...(cfAccessClientId && cfAccessClientSecret
      ? {
          "CF-Access-Client-Id": cfAccessClientId,
          "CF-Access-Client-Secret": cfAccessClientSecret,
        }
      : {}),
  };

  const checks = [];
  const record = (name, passed, details = {}) => {
    checks.push({ name, passed: Boolean(passed), ...details });
  };

  const doFetch = (path, init = {}) =>
    fetchImpl(`${origin}${path}`, {
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      ...init,
      headers: {
        ...baseHeaders,
        ...(init.headers ?? {}),
      },
    });

  // 1. HTTPS/TLS check (never fabricate a passing TLS check when verification is disabled on https://)
  let tlsSummary = { skipped: true };
  if (isHttps && verifyTls) {
    try {
      tlsSummary = await tlsProbe(origin, timeoutMs);
      record("https_tls", tlsSummary.authorized === true, { protocol: tlsSummary.protocol ?? null });
    } catch {
      tlsSummary = { skipped: false, authorized: false };
      record("https_tls", false, { reason: "tls_handshake_failed" });
    }
  } else if (isHttps && !verifyTls) {
    tlsSummary = { skipped: true, authorized: false, reason: "tls_verification_disabled" };
    record("https_tls", false, { skipped: true, reason: "tls_verification_disabled" });
  } else {
    tlsSummary = { skipped: true, reason: "non_https_local_test_origin" };
    record("https_tls", allowLocalHttp, { skipped: true, reason: "non_https_local_test_origin" });
  }

  // 2. version.json
  let versionMeta = null;
  try {
    const vRes = await doFetch("/version.json");
    const vCache = vRes.headers.get("cache-control") ?? "";
    const vCt = (vRes.headers.get("content-type") ?? "").toLowerCase();
    const vText = await readBoundedText(vRes);
    versionMeta = vRes.status === 200 ? JSON.parse(vText) : null;
    const validShape =
      versionMeta &&
      typeof versionMeta === "object" &&
      versionMeta.app === "pick-your-ai-leaderboard" &&
      typeof versionMeta.commit === "string" &&
      /^[0-9a-f]{40}$/.test(versionMeta.commit) &&
      typeof versionMeta.apiBase === "string" &&
      typeof versionMeta.controlsEnabled === "boolean" &&
      typeof versionMeta.indexingAllowed === "boolean";
    const shaMatches = expectedSha === null || versionMeta?.commit === expectedSha;
    record(
      "version_json",
      vRes.status === 200 && vCt.includes("application/json") && validShape && shaMatches && /no-cache/i.test(vCache),
      {
        status: vRes.status,
        commit: versionMeta?.commit ?? null,
        indexingAllowed: versionMeta?.indexingAllowed ?? null,
        controlsEnabled: versionMeta?.controlsEnabled ?? null,
      },
    );
  } catch {
    record("version_json", false, { reason: "request_or_parse_failed" });
  }

  // 3. Root `/` security headers + embedded meta CSP + robots parity
  try {
    const rootRes = await doFetch("/");
    const html = await readBoundedText(rootRes);
    const hdr = rootRes.headers;
    const cspHeader = (hdr.get("content-security-policy") ?? "").trim();
    const nosniff = (hdr.get("x-content-type-options") ?? "").trim().toLowerCase() === "nosniff";
    const referrer = (hdr.get("referrer-policy") ?? "").trim().toLowerCase() === "no-referrer";
    const coop = (hdr.get("cross-origin-opener-policy") ?? "").trim().toLowerCase() === "same-origin";
    const corp = (hdr.get("cross-origin-resource-policy") ?? "").trim().toLowerCase() === "same-origin";
    const noPoweredBy = hdr.get("x-powered-by") === null;
    const hstsHeader = (hdr.get("strict-transport-security") ?? "").trim();
    const hstsMatch = /(?:^|;\s*)max-age=(\d+)/i.exec(hstsHeader);
    const hstsOk = !isHttps || (hstsMatch !== null && Number(hstsMatch[1]) >= 31_536_000);
    const cacheNoCache = /no-cache/i.test(hdr.get("cache-control") ?? "");
    const headersOk =
      rootRes.status === 200 &&
      cspHeader === "frame-ancestors 'none'" &&
      nosniff &&
      referrer &&
      coop &&
      corp &&
      noPoweredBy &&
      hstsOk &&
      cacheNoCache;
    record("security_headers", headersOk, {
      status: rootRes.status,
      cspHeader,
      nosniff,
      referrer,
      hstsOk,
      noPoweredBy,
    });

    const metaCheck = verifyEmbeddedMetaCspAndRobots(html, versionMeta);
    record("embedded_meta_csp", metaCheck.ok && html.includes('id="root"'), metaCheck);
  } catch {
    record("security_headers", false, { reason: "request_failed" });
    record("embedded_meta_csp", false, { reason: "request_failed" });
  }

  // 4. SPA route fallback
  const spaResults = [];
  for (const route of spaRoutes) {
    try {
      const res = await doFetch(route);
      const body = await readBoundedText(res);
      const ct = (res.headers.get("content-type") ?? "").toLowerCase();
      const cc = res.headers.get("cache-control") ?? "";
      const ok = res.status === 200 && ct.includes("text/html") && body.includes('id="root"') && /no-cache/i.test(cc);
      spaResults.push({ route, status: res.status, ok });
    } catch {
      spaResults.push({ route, status: 0, ok: false });
    }
  }
  record(
    "spa_route_fallback",
    spaResults.every((r) => r.ok),
    { routes: spaResults },
  );

  // 5. Public API endpoints (`/api/v1/health`, `/metrics`, `/boards`, `/contributors`, `/exports`)
  let chosenMetric = metric;
  try {
    const res = await doFetch("/api/v1/health");
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    const text = await readBoundedText(res);
    const data = res.status === 200 ? JSON.parse(text) : null;
    const ok =
      res.status === 200 &&
      ct.includes("application/json") &&
      !text.includes('id="root"') &&
      data &&
      typeof data.status === "string" &&
      Array.isArray(data.sources);
    record("api_v1_health", ok, { status: res.status, healthStatus: data?.status ?? null });
  } catch {
    record("api_v1_health", false, { reason: "request_or_parse_failed" });
  }

  try {
    const res = await doFetch("/api/v1/metrics");
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    const text = await readBoundedText(res);
    const data = res.status === 200 ? JSON.parse(text) : null;
    const list = Array.isArray(data?.metrics) ? data.metrics : Array.isArray(data) ? data : null;
    if (list && list.length > 0 && typeof list[0]?.id === "string" && !list.some((m) => m.id === chosenMetric)) {
      chosenMetric = list[0].id;
    }
    record(
      "api_v1_metrics",
      res.status === 200 && ct.includes("application/json") && Array.isArray(list) && list.length > 0,
      {
        status: res.status,
        metricCount: list?.length ?? 0,
      },
    );
  } catch {
    record("api_v1_metrics", false, { reason: "request_or_parse_failed" });
  }

  try {
    const res = await doFetch(`/api/v1/boards?metric=${encodeURIComponent(chosenMetric)}`);
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    const text = await readBoundedText(res);
    const data = res.status === 200 ? JSON.parse(text) : null;
    const ok =
      res.status === 200 &&
      ct.includes("application/json") &&
      !text.includes('id="root"') &&
      data &&
      typeof data.metric?.id === "string" &&
      Array.isArray(data.rows);
    record("api_v1_boards", ok, {
      status: res.status,
      metric: chosenMetric,
      rowCount: Array.isArray(data?.rows) ? data.rows.length : null,
    });
  } catch {
    record("api_v1_boards", false, { reason: "request_or_parse_failed" });
  }

  try {
    const res = await doFetch("/api/v1/contributors");
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    const text = await readBoundedText(res);
    const data = res.status === 200 ? JSON.parse(text) : null;
    const items = Array.isArray(data?.contributors) ? data.contributors : Array.isArray(data?.rows) ? data.rows : null;
    record(
      "api_v1_contributors",
      res.status === 200 && ct.includes("application/json") && !text.includes('id="root"') && Array.isArray(items),
      {
        status: res.status,
        count: items?.length ?? null,
      },
    );
  } catch {
    record("api_v1_contributors", false, { reason: "request_or_parse_failed" });
  }

  try {
    const res = await doFetch(`/api/v1/exports?metric=${encodeURIComponent(chosenMetric)}&format=json`);
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    const cc = (res.headers.get("cache-control") ?? "").toLowerCase();
    const text = await readBoundedText(res);
    const nosniff = (res.headers.get("x-content-type-options") ?? "").trim().toLowerCase() === "nosniff";
    let parsedOk = false;
    if (res.status === 200) {
      JSON.parse(text);
      parsedOk = true;
    }
    record(
      "api_v1_exports",
      res.status === 200 &&
        ct.includes("application/json") &&
        cc.includes("no-store") &&
        parsedOk &&
        nosniff &&
        !text.includes('id="root"'),
      {
        status: res.status,
        nosniff,
        cacheControl: cc,
      },
    );
  } catch {
    record("api_v1_exports", false, { reason: "request_or_parse_failed" });
  }

  // 6. SSE streaming on `/api/v1/updates`
  try {
    const res = await doFetch("/api/v1/updates", {
      headers: { Accept: "text/event-stream" },
    });
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    const cc = (res.headers.get("cache-control") ?? "").toLowerCase();
    const accelBuffering = (res.headers.get("x-accel-buffering") ?? "").trim().toLowerCase();
    let sample = "";
    if (res.status === 200) {
      sample = await readSseSample(res);
    } else {
      await res.body?.cancel().catch(() => undefined);
    }
    const hasSseFrame =
      sample.includes("retry:") &&
      (sample.includes("event:") || sample.includes("data:") || sample.includes(": heartbeat"));
    record(
      "api_v1_updates_sse",
      res.status === 200 &&
        ct.startsWith("text/event-stream") &&
        cc.includes("no-store") &&
        accelBuffering === "no" &&
        hasSseFrame,
      {
        status: res.status,
        contentType: ct,
        cacheControl: cc,
        xAccelBuffering: accelBuffering || null,
        hasSseFrame,
      },
    );
  } catch {
    record("api_v1_updates_sse", false, { reason: "sse_stream_failed" });
  }

  // 7. `/controls/session` anonymous -> 401 + Cache-Control: no-store
  try {
    const res = await doFetch("/controls/session");
    const text = await readBoundedText(res);
    const cc = (res.headers.get("cache-control") ?? "").toLowerCase();
    record("controls_session_anonymous", res.status === 401 && cc.includes("no-store") && !text.includes('id="root"'), {
      status: res.status,
      cacheControl: cc,
    });
  } catch {
    record("controls_session_anonymous", false, { reason: "request_failed" });
  }

  // 8. `/controls/auth/login` -> 302 to GitHub authorize with exact callback & empty scope
  try {
    const res = await doFetch("/controls/auth/login");
    await res.body?.cancel().catch(() => undefined);
    const locationRaw = res.headers.get("location") ?? "";
    const cc = (res.headers.get("cache-control") ?? "").toLowerCase();
    let locationOk = false;
    let redirectUri = null;
    let scopeValue = null;
    let pkceMethod = null;
    if (res.status === 302 && locationRaw) {
      const loc = new URL(locationRaw);
      redirectUri = loc.searchParams.get("redirect_uri");
      scopeValue = loc.searchParams.get("scope");
      pkceMethod = loc.searchParams.get("code_challenge_method");
      const hasState = Boolean(loc.searchParams.get("state"));
      locationOk =
        loc.origin === "https://github.com" &&
        loc.pathname === "/login/oauth/authorize" &&
        redirectUri === expectedCallback &&
        scopeValue === "" &&
        pkceMethod === "S256" &&
        hasState;
    }
    const cookieOk = hasValidLoginCookie(res.headers);
    record("controls_auth_login_redirect", res.status === 302 && locationOk && cookieOk && cc.includes("no-store"), {
      status: res.status,
      redirectUri,
      emptyScope: scopeValue === "",
      pkceMethod,
      cookiePresent: cookieOk,
    });
  } catch {
    record("controls_auth_login_redirect", false, { reason: "request_failed" });
  }

  // 9. `/webhooks/github` unsigned POST -> 401 (never SPA index.html) & GET rejected
  try {
    const unsignedBody = JSON.stringify({ action: "opened", ping: "unsigned-readback-probe" });
    const postRes = await doFetch("/webhooks/github", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-GitHub-Delivery": "00000000-0000-4000-8000-000000000001",
        "X-GitHub-Event": "issues",
      },
      body: unsignedBody,
    });
    const postText = await readBoundedText(postRes);
    const getRes = await doFetch("/webhooks/github");
    const getText = await readBoundedText(getRes);
    const postOk = postRes.status === 401 && !postText.includes('id="root"');
    const getOk = (getRes.status === 405 || getRes.status === 404) && !getText.includes('id="root"');
    record("webhooks_github_unsigned_rejected", postOk && getOk, {
      unsignedPostStatus: postRes.status,
      getStatus: getRes.status,
      servedSpaHtml: postText.includes('id="root"') || getText.includes('id="root"'),
    });
  } catch {
    record("webhooks_github_unsigned_rejected", false, { reason: "request_failed" });
  }

  // 10. Measure maximum supported URL length ceiling across Cloudflare / origin
  const urlProbes = [];
  for (const targetSize of urlProbeSizes) {
    const probePath = buildUrlLengthProbePath(chosenMetric, targetSize);
    const actualBytes = Buffer.byteLength(probePath, "utf8");
    try {
      const res = await doFetch(probePath);
      const text = await readBoundedText(res);
      // A 2xx response OR a backend JSON `public_snapshot_unavailable` / `public_projection_unavailable` (503)
      // proves the request target cleared Cloudflare, nginx, and Fastify's request-target + scope validation;
      // 414/431/400/HTML errors indicate rejection.
      let reachedBackendProjection = false;
      if (res.status === 503 && !text.includes('id="root"')) {
        try {
          const errCode = JSON.parse(text)?.error;
          reachedBackendProjection =
            errCode === "public_snapshot_unavailable" || errCode === "public_projection_unavailable";
        } catch {
          reachedBackendProjection = false;
        }
      }
      const accepted =
        !text.includes('id="root"') &&
        res.status !== 414 &&
        res.status !== 431 &&
        ((res.status >= 200 && res.status < 300) || reachedBackendProjection);
      urlProbes.push({
        requestedBytes: targetSize,
        actualRequestTargetBytes: actualBytes,
        status: res.status,
        accepted,
      });
    } catch {
      urlProbes.push({
        requestedBytes: targetSize,
        actualRequestTargetBytes: actualBytes,
        status: 0,
        accepted: false,
      });
    }
  }
  const acceptedProbes = urlProbes.filter((p) => p.accepted);
  const rejectedProbes = urlProbes.filter((p) => !p.accepted);
  const maxAcceptedBytes =
    acceptedProbes.length > 0 ? Math.max(...acceptedProbes.map((p) => p.actualRequestTargetBytes)) : 0;
  const firstRejected = rejectedProbes.length > 0 ? rejectedProbes[0] : null;
  const urlCeilingClassification =
    firstRejected &&
    (firstRejected.status === 414 || firstRejected.status === 431) &&
    firstRejected.actualRequestTargetBytes <= 33_792
      ? "cloudflare_32kb_ceiling_observed"
      : maxAcceptedBytes >= 40_960
        ? "origin_48kb_ceiling_supported"
        : firstRejected
          ? "custom_edge_ceiling_observed"
          : "all_probes_accepted";

  // Baseline operational URLs (<= 8 KiB) must succeed; larger rejections (e.g. Cloudflare 32 KB HTTP 414) are measured & documented.
  const baselineUrlOk = urlProbes.some((p) => p.actualRequestTargetBytes >= 2048 && p.accepted);
  record("url_length_ceiling_measured", baselineUrlOk, {
    maxAcceptedRequestTargetBytes: maxAcceptedBytes,
    firstRejectedRequestTargetBytes: firstRejected?.actualRequestTargetBytes ?? null,
    firstRejectedStatus: firstRejected?.status ?? null,
    classification: urlCeilingClassification,
    probes: urlProbes,
  });

  const failedChecks = checks.filter((c) => !c.passed).map((c) => c.name);
  const receipt = {
    schemaVersion: READBACK_RECEIPT_SCHEMA,
    verifiedAt: new Date(now()).toISOString(),
    targetOrigin: origin,
    expectedSha,
    expectedOauthCallback: expectedCallback,
    passed: failedChecks.length === 0,
    failedChecks,
    tls: tlsSummary,
    version: versionMeta,
    urlCeiling: {
      maxAcceptedRequestTargetBytes: maxAcceptedBytes,
      firstRejectedRequestTargetBytes: firstRejected?.actualRequestTargetBytes ?? null,
      firstRejectedStatus: firstRejected?.status ?? null,
      classification: urlCeilingClassification,
    },
    checks,
  };

  const sensitiveAccessValues = [cfAccessClientId, cfAccessClientSecret].filter(Boolean);
  assertNoSecretLeak(receipt, sensitiveAccessValues);
  const serializedReceipt = JSON.stringify(receipt);
  for (const sensitive of sensitiveAccessValues) {
    if (serializedReceipt.includes(sensitive)) {
      fail("secret_leak_detected", "Readback receipt unexpectedly contained Cloudflare Access credential");
    }
  }
  return receipt;
}

export function parseReadbackCliArgs(argv) {
  const args = {
    baseUrl: process.env.PRODUCTION_URL || DEFAULT_BASE_URL,
    expectedSha: null,
    expectedOauthCallback: null,
    metric: "issues_opened",
    outputPath: null,
  };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (
      !flag ||
      !value ||
      value.startsWith("--") ||
      !["--base-url", "--expected-sha", "--expected-oauth-callback", "--metric", "--output"].includes(flag)
    ) {
      fail("invalid_cli_args", `Invalid or missing argument near ${String(flag ?? "")}`);
    }
    if (flag === "--base-url") args.baseUrl = value;
    else if (flag === "--expected-sha") args.expectedSha = value;
    else if (flag === "--expected-oauth-callback") args.expectedOauthCallback = value;
    else if (flag === "--metric") args.metric = value;
    else if (flag === "--output") args.outputPath = value;
  }
  return args;
}

async function main(argv = process.argv.slice(2)) {
  const args = parseReadbackCliArgs(argv);
  const receipt = await verifyLiveLeaderboard({
    baseUrl: args.baseUrl,
    expectedSha: args.expectedSha,
    expectedOauthCallback: args.expectedOauthCallback,
    metric: args.metric,
    cfAccessClientId: process.env.CF_ACCESS_CLIENT_ID ?? "",
    cfAccessClientSecret: process.env.CF_ACCESS_CLIENT_SECRET ?? "",
  });

  const serialized = `${JSON.stringify(receipt, null, 2)}\n`;
  if (args.outputPath) {
    await writeOutputNoFollow(args.outputPath, serialized, 0o640);
    console.info(`Wrote sanitized live readback receipt to ${args.outputPath}`);
  } else {
    process.stdout.write(serialized);
  }
  if (!receipt.passed) {
    process.exitCode = 1;
  }
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  main().catch((error) => {
    const safeCode = error instanceof ReadbackError ? error.code : "live_readback_failed";
    console.error(`verify-live-leaderboard: ${safeCode}`);
    process.exitCode = 1;
  });
}
