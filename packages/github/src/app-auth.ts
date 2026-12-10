import { createHash, createPrivateKey, createSign, type KeyObject } from "node:crypto";
import { GithubClientError } from "./client.js";
import { classifyGithubFailure } from "./index.js";

const GITHUB_API_ORIGIN = "https://api.github.com";
const DEFAULT_API_VERSION = "2022-11-28";
const DEFAULT_REFRESH_MARGIN_MS = 300_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 65_536;
const DEFAULT_JWT_LIFETIME_SECONDS = 480;
const DEFAULT_JWT_CLOCK_SKEW_SECONDS = 60;
const MAX_GITHUB_JWT_WINDOW_SECONDS = 600;
const MIN_RSA_MODULUS_BITS = 2048;

const APP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const INSTALLATION_SOURCE_RE = /^(?:installation:)?([1-9][0-9]{0,15})$/;
const UNSAFE_HEADER_VALUE_RE = /[\r\n\u0000-\u001f\u007f]/;

export class GithubAppAuthError extends Error {
  constructor(
    public readonly code: string,
    message = code,
  ) {
    super(message);
    this.name = "GithubAppAuthError";
  }
}

export interface GithubAppJwtOptions {
  appId: string;
  privateKey: string | Buffer | KeyObject;
  now?: () => number;
  lifetimeSeconds?: number;
  clockSkewSeconds?: number;
}

export interface GithubAppTokenProviderOptions {
  appId: string;
  privateKey: string | Buffer | KeyObject;
  /** Strictly enforced to https://api.github.com; rejects non-HTTPS or alternate origins. */
  apiOrigin?: string;
  apiVersion?: string;
  /** Optional explicit allowlist of approved numeric installation IDs. */
  installationIds?: Iterable<number>;
  /** Optional per-installation repository ID allowlists for least-privilege token scoping. */
  repositoryIdsByInstallation?: ReadonlyMap<number, readonly number[]>;
  /** Refresh cached installation tokens this many ms before expires_at (default 5 minutes). */
  refreshMarginMs?: number;
  timeoutMs?: number;
  maxResponseBytes?: number;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}

export interface GithubAppGrantMetadata {
  readonly installationId: number;
  readonly repositorySelection: "all" | "selected" | "unknown";
  readonly permissions: Readonly<Record<string, string>>;
  readonly expiresAt: string;
}

export interface GithubAppTokenProvider {
  /** Satisfies GithubClientOptions["token"]: resolves a cached or freshly minted installation token. */
  token: (source: string) => Promise<string | undefined>;
  /** Returns sanitized non-secret grant metadata (permissions & repository_selection) from the last exchange. */
  getLastGrantMetadata: (source: string) => GithubAppGrantMetadata | undefined;
  /** Evict cached token for a source so the next request mints a fresh token. */
  invalidate: (source: string) => void;
  /** Wipe all cached tokens from memory (e.g. during shutdown). */
  invalidateAll: () => void;
  /** Permanently revoke an installation in this process; future token() calls fail closed. */
  revokeInstallation: (installationId: number) => void;
  /** Wraps fetch for GithubReadClient to evict stale tokens on 401 and fail closed on persistent 401. */
  createAuthAwareFetch: (baseFetch?: typeof globalThis.fetch) => typeof globalThis.fetch;
}

interface CachedInstallationToken {
  token: string;
  tokenDigest: string;
  expiresAtMs: number;
  mintedAtMs: number;
  grant: GithubAppGrantMetadata;
}

function base64url(input: Buffer | string): string {
  return (typeof input === "string" ? Buffer.from(input, "utf8") : input).toString("base64url");
}

function digestToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function validateAppId(appId: string): string {
  if (typeof appId !== "string" || !APP_ID_RE.test(appId)) {
    throw new GithubAppAuthError("invalid_github_app_id", "Invalid GitHub App identifier");
  }
  return appId;
}

function parseRsaPrivateKey(raw: string | Buffer | KeyObject): KeyObject {
  let key: KeyObject;
  try {
    key = typeof raw === "string" || Buffer.isBuffer(raw) ? createPrivateKey(raw) : raw;
  } catch {
    throw new GithubAppAuthError("invalid_github_app_private_key", "GitHub App private key could not be parsed");
  }
  if (!key || typeof key !== "object" || key.type !== "private" || key.asymmetricKeyType !== "rsa") {
    throw new GithubAppAuthError("invalid_github_app_private_key", "GitHub App key must be an RSA private key");
  }
  const bits = key.asymmetricKeyDetails?.modulusLength;
  if (bits !== undefined && bits < MIN_RSA_MODULUS_BITS) {
    throw new GithubAppAuthError("weak_github_app_private_key", "GitHub App RSA key must be at least 2048 bits");
  }
  return key;
}

function parseInstallationSource(source: string): number {
  if (typeof source !== "string") {
    throw new GithubAppAuthError("invalid_installation_source", "Invalid GitHub installation source");
  }
  const match = INSTALLATION_SOURCE_RE.exec(source.trim());
  if (!match) {
    throw new GithubAppAuthError("invalid_installation_source", "Invalid GitHub installation source");
  }
  const id = Number(match[1]);
  if (!Number.isSafeInteger(id) || id < 1) {
    throw new GithubAppAuthError("invalid_installation_source", "Invalid GitHub installation source");
  }
  return id;
}

function assertStrictGithubApiOrigin(raw: string | undefined): string {
  const value = raw ?? GITHUB_API_ORIGIN;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new GithubAppAuthError("invalid_github_api_origin", "GitHub API origin must be https://api.github.com");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.origin !== GITHUB_API_ORIGIN ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash
  ) {
    throw new GithubAppAuthError("invalid_github_api_origin", "GitHub API origin must be https://api.github.com");
  }
  return GITHUB_API_ORIGIN;
}

/** Zero-dependency RS256 GitHub App JWT signer (strictly within GitHub's 10-minute window). */
export function signGithubAppJwt(options: GithubAppJwtOptions): string {
  const appId = validateAppId(options.appId);
  const key = parseRsaPrivateKey(options.privateKey);
  const now = options.now ?? Date.now;
  const lifetimeSeconds = options.lifetimeSeconds ?? DEFAULT_JWT_LIFETIME_SECONDS;
  const clockSkewSeconds = options.clockSkewSeconds ?? DEFAULT_JWT_CLOCK_SKEW_SECONDS;

  if (
    !Number.isInteger(lifetimeSeconds) ||
    lifetimeSeconds < 60 ||
    lifetimeSeconds > 540 ||
    !Number.isInteger(clockSkewSeconds) ||
    clockSkewSeconds < 0 ||
    clockSkewSeconds > 60 ||
    clockSkewSeconds + lifetimeSeconds > MAX_GITHUB_JWT_WINDOW_SECONDS
  ) {
    throw new GithubAppAuthError("invalid_jwt_window", "GitHub App JWT lifetime must stay within 10 minutes");
  }

  const nowMs = now();
  if (!Number.isFinite(nowMs) || nowMs <= 0) {
    throw new GithubAppAuthError("invalid_clock", "Invalid clock timestamp");
  }
  const nowSec = Math.floor(nowMs / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(
    JSON.stringify({
      iat: nowSec - clockSkewSeconds,
      exp: nowSec + lifetimeSeconds,
      iss: appId,
    }),
  );
  const signingInput = `${header}.${payload}`;
  try {
    const signer = createSign("RSA-SHA256");
    signer.update(signingInput);
    signer.end();
    const signature = signer.sign(key);
    return `${signingInput}.${base64url(signature)}`;
  } catch {
    throw new GithubAppAuthError("jwt_signing_failed", "Failed to sign GitHub App JWT");
  }
}

async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  if (!response.body) return {};
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      total += item.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new GithubAppAuthError("token_response_too_large", "GitHub token response exceeded byte limit");
      }
      chunks.push(item.value);
    }
    if (total === 0) return {};
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(merged);
    return text.trim() ? (JSON.parse(text) as unknown) : {};
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/**
 * Zero-dependency GitHub App installation access token provider with RS256 JWT signing,
 * strict https://api.github.com enforcement, bounded caching with pre-expiry refresh,
 * single-flight deduplication, and explicit revocation/401 eviction.
 */
export function createGithubAppTokenProvider(options: GithubAppTokenProviderOptions): GithubAppTokenProvider {
  const appId = validateAppId(options.appId);
  const privateKey = parseRsaPrivateKey(options.privateKey);
  const apiOrigin = assertStrictGithubApiOrigin(options.apiOrigin);
  const apiVersion = options.apiVersion ?? DEFAULT_API_VERSION;
  const refreshMarginMs = options.refreshMarginMs ?? DEFAULT_REFRESH_MARGIN_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;

  if (!Number.isSafeInteger(refreshMarginMs) || refreshMarginMs < 30_000 || refreshMarginMs > 1_800_000) {
    throw new GithubAppAuthError("invalid_refresh_margin", "refreshMarginMs must be between 30s and 30m");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 60_000) {
    throw new GithubAppAuthError("invalid_timeout", "timeoutMs must be between 1s and 60s");
  }
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1_024 || maxResponseBytes > 1_048_576) {
    throw new GithubAppAuthError("invalid_max_response_bytes", "maxResponseBytes out of bounds");
  }
  if (typeof apiVersion !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(apiVersion)) {
    throw new GithubAppAuthError("invalid_api_version", "Invalid GitHub API version");
  }
  if (typeof fetchImpl !== "function") {
    throw new GithubAppAuthError("invalid_fetch", "Fetch implementation required");
  }

  let allowedInstallations: Set<number> | null = null;
  if (options.installationIds !== undefined) {
    allowedInstallations = new Set<number>();
    for (const id of options.installationIds) {
      if (!Number.isSafeInteger(id) || id < 1) {
        throw new GithubAppAuthError("invalid_installation_allowlist", "Installation IDs must be positive integers");
      }
      allowedInstallations.add(id);
    }
    if (allowedInstallations.size === 0) {
      throw new GithubAppAuthError("empty_installation_allowlist", "Installation allowlist cannot be empty");
    }
  }

  const scopedRepositories = new Map<number, readonly number[]>();
  if (options.repositoryIdsByInstallation !== undefined) {
    for (const [installationId, repoIds] of options.repositoryIdsByInstallation.entries()) {
      if (!Number.isSafeInteger(installationId) || installationId < 1) {
        throw new GithubAppAuthError("invalid_installation_allowlist", "Invalid installation ID in repository map");
      }
      if (!Array.isArray(repoIds) || repoIds.length === 0 || repoIds.length > 500) {
        throw new GithubAppAuthError("invalid_repository_scope", "Repository ID scope must contain 1..500 IDs");
      }
      const unique = [...new Set(repoIds)];
      if (unique.some((id) => !Number.isSafeInteger(id) || id < 1)) {
        throw new GithubAppAuthError("invalid_repository_scope", "Repository IDs must be positive integers");
      }
      scopedRepositories.set(installationId, Object.freeze(unique.sort((a, b) => a - b)));
    }
  }

  const cache = new Map<number, CachedInstallationToken>();
  const digestToInstallation = new Map<string, number>();
  const inFlight = new Map<number, Promise<CachedInstallationToken>>();
  const revoked = new Set<number>();

  function evictInstallation(installationId: number): void {
    const existing = cache.get(installationId);
    if (existing) {
      digestToInstallation.delete(existing.tokenDigest);
      cache.delete(installationId);
    }
  }

  async function exchangeInstallationToken(installationId: number, source: string): Promise<CachedInstallationToken> {
    if (revoked.has(installationId)) {
      throw new GithubClientError({ kind: "authentication_required", visibility: "unknown", status: 401 }, source);
    }
    const jwt = signGithubAppJwt({ appId, privateKey, now });
    const endpoint = `${apiOrigin}/app/installations/${installationId}/access_tokens`;
    const repositoryIds = scopedRepositories.get(installationId);
    const bodyText = repositoryIds ? JSON.stringify({ repository_ids: repositoryIds }) : undefined;

    let response: Response;
    try {
      response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${jwt}`,
          "X-GitHub-Api-Version": apiVersion,
          "User-Agent": "pick-your-ai-leaderboard",
          ...(bodyText ? { "Content-Type": "application/json" } : {}),
        },
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
        ...(bodyText ? { body: bodyText } : {}),
      });
    } catch {
      throw new GithubClientError({ kind: "transient_failure", visibility: "unknown" }, source);
    }

    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => undefined);
      throw new GithubClientError({ kind: "unsafe_request" }, source);
    }

    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      if (response.status === 401 || response.status === 403 || response.status === 404) {
        evictInstallation(installationId);
      }
      const outcome = classifyGithubFailure({
        status: response.status,
        headers: response.headers,
        now: new Date(now()),
      });
      throw new GithubClientError(outcome, source);
    }

    let payload: unknown;
    try {
      payload = await readBoundedJson(response, maxResponseBytes);
    } catch {
      throw new GithubClientError({ kind: "invalid_response" }, source);
    }

    if (
      !payload ||
      typeof payload !== "object" ||
      Array.isArray(payload) ||
      typeof (payload as Record<string, unknown>).token !== "string" ||
      typeof (payload as Record<string, unknown>).expires_at !== "string"
    ) {
      throw new GithubClientError({ kind: "invalid_response" }, source);
    }

    const tokenValue = (payload as Record<string, unknown>).token as string;
    const expiresAtRaw = (payload as Record<string, unknown>).expires_at as string;
    const expiresAtMs = Date.parse(expiresAtRaw);
    const mintedAtMs = now();

    if (
      tokenValue.length < 10 ||
      tokenValue.length > 4096 ||
      UNSAFE_HEADER_VALUE_RE.test(tokenValue) ||
      !Number.isFinite(expiresAtMs) ||
      expiresAtMs <= mintedAtMs
    ) {
      throw new GithubClientError({ kind: "invalid_response" }, source);
    }

    if (revoked.has(installationId)) {
      throw new GithubClientError({ kind: "authentication_required", visibility: "unknown", status: 401 }, source);
    }

    const rawPermissions = (payload as Record<string, unknown>).permissions;
    const sanitizedPermissions: Record<string, string> = {};
    if (rawPermissions && typeof rawPermissions === "object" && !Array.isArray(rawPermissions)) {
      for (const [permKey, permVal] of Object.entries(rawPermissions as Record<string, unknown>)) {
        if (/^[a-z][a-z0-9_]{0,63}$/.test(permKey) && typeof permVal === "string" && /^[a-z]{1,16}$/.test(permVal)) {
          sanitizedPermissions[permKey] = permVal;
        }
      }
    }
    const rawSelection = (payload as Record<string, unknown>).repository_selection;
    const repositorySelection: "all" | "selected" | "unknown" =
      rawSelection === "selected" || rawSelection === "all" ? rawSelection : "unknown";
    const grant: GithubAppGrantMetadata = Object.freeze({
      installationId,
      repositorySelection,
      permissions: Object.freeze(sanitizedPermissions),
      expiresAt: new Date(expiresAtMs).toISOString(),
    });

    const tokenDigest = digestToken(tokenValue);
    evictInstallation(installationId);
    const entry: CachedInstallationToken = { token: tokenValue, tokenDigest, expiresAtMs, mintedAtMs, grant };
    cache.set(installationId, entry);
    digestToInstallation.set(tokenDigest, installationId);
    return entry;
  }

  async function resolveToken(source: string, forceRefresh = false): Promise<string | undefined> {
    let installationId: number;
    try {
      installationId = parseInstallationSource(source);
    } catch {
      throw new GithubClientError({ kind: "unsafe_request" }, source);
    }

    if (allowedInstallations && !allowedInstallations.has(installationId)) {
      throw new GithubClientError({ kind: "permission_denied", visibility: "unknown", status: 403 }, source);
    }
    if (revoked.has(installationId)) {
      throw new GithubClientError({ kind: "authentication_required", visibility: "unknown", status: 401 }, source);
    }

    if (!forceRefresh) {
      const cached = cache.get(installationId);
      if (cached && cached.expiresAtMs - refreshMarginMs > now()) {
        return cached.token;
      }
    } else {
      evictInstallation(installationId);
    }

    let pending = inFlight.get(installationId);
    if (!pending) {
      pending = exchangeInstallationToken(installationId, source).finally(() => {
        if (inFlight.get(installationId) === pending) {
          inFlight.delete(installationId);
        }
      });
      inFlight.set(installationId, pending);
    }
    const entry = await pending;
    return entry.token;
  }

  function invalidate(source: string): void {
    try {
      const installationId = parseInstallationSource(source);
      evictInstallation(installationId);
    } catch {
      // Ignore malformed source labels during invalidation.
    }
  }

  function invalidateAll(): void {
    cache.clear();
    digestToInstallation.clear();
  }

  function revokeInstallation(installationId: number): void {
    if (!Number.isSafeInteger(installationId) || installationId < 1) {
      throw new GithubAppAuthError("invalid_installation_source", "Invalid installation ID");
    }
    revoked.add(installationId);
    evictInstallation(installationId);
  }

  function createAuthAwareFetch(baseFetch: typeof globalThis.fetch = fetchImpl): typeof globalThis.fetch {
    return async (input, init) => {
      const response = await baseFetch(input, init);
      if (response.status !== 401) return response;

      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      let targetUrl: URL;
      try {
        targetUrl = new URL(rawUrl);
      } catch {
        return response;
      }
      if (targetUrl.origin !== apiOrigin) return response;

      const requestHeaders = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      const authHeader = requestHeaders.get("authorization");
      const bearerMatch = authHeader ? /^Bearer\s+(\S+)$/i.exec(authHeader.trim()) : null;
      if (!bearerMatch) return response;

      const usedDigest = digestToken(bearerMatch[1]!);
      const installationId = digestToInstallation.get(usedDigest);
      if (installationId === undefined) return response;

      evictInstallation(installationId);
      if (revoked.has(installationId)) return response;

      // Cancel the first 401 body before retrying once with a freshly minted installation token.
      void response.body?.cancel().catch(() => undefined);

      let refreshedToken: string | undefined;
      try {
        refreshedToken = await resolveToken(`installation:${installationId}`, true);
      } catch {
        return new Response(JSON.stringify({ message: "authentication_required" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      if (!refreshedToken) {
        return new Response(JSON.stringify({ message: "authentication_required" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }

      const retryHeaders = new Headers(requestHeaders);
      retryHeaders.set("Authorization", `Bearer ${refreshedToken}`);
      const retryResponse = await baseFetch(input, { ...init, headers: retryHeaders });
      if (retryResponse.status === 401) {
        // Freshly minted token was also rejected; evict and let GithubReadClient fail closed.
        evictInstallation(installationId);
      }
      return retryResponse;
    };
  }

  function getLastGrantMetadata(source: string): GithubAppGrantMetadata | undefined {
    try {
      const installationId = parseInstallationSource(source);
      return cache.get(installationId)?.grant;
    } catch {
      return undefined;
    }
  }

  return {
    token: (source) => resolveToken(source, false),
    getLastGrantMetadata,
    invalidate,
    invalidateAll,
    revokeInstallation,
    createAuthAwareFetch,
  };
}
