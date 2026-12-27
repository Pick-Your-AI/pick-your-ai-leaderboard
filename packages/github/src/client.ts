import { createHash } from "node:crypto";
import { classifyGithubFailure, nextRestLink, type EndpointOutcome, type GraphqlPage } from "./index.js";
import { CheckpointLimitError, type CheckpointStore, type RepositoryCheckpointStore } from "./checkpoints.js";
import { GithubQuotaObservations, type QuotaDiagnostics } from "./quota.js";

export class GithubClientError extends Error {
  constructor(
    public readonly outcome: EndpointOutcome | { kind: "invalid_response" | "unsafe_request" | "invalid_checkpoint" },
    public readonly source: string,
  ) {
    super(`GitHub source request failed: ${outcome.kind}`);
    this.name = "GithubClientError";
  }
}

export interface GithubClientOptions {
  /** Installation/account authorization boundary; use the same ID for one quota pool. */
  token: (source: string) => Promise<string | undefined>;
  checkpoints: CheckpointStore;
  /** Explicitly configured API authority, including approved Enterprise hosts. */
  apiOrigin?: string;
  graphqlPath?: string;
  apiVersion?: string;
  concurrency?: number;
  maxRetries?: number;
  timeoutMs?: number;
  maxResponseBytes?: number;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  random?: () => number;
}

interface CachedResponse {
  version: 1;
  etag: string;
  body: unknown;
  link: string | null;
}
interface ScanCheckpoint {
  version: 1;
  fingerprint: string;
  next: string | null;
  visited: string[];
  items: unknown[];
  complete: boolean;
}

export interface RestScan<T> {
  source: string;
  /** Stable operation identity; change it when selection semantics change. */
  key: string;
  url: string;
  maxPages: number;
  select: (body: unknown) => readonly T[];
  /** A deliberate refresh replaces a finished scan; interrupted scans resume by default. */
  refresh?: boolean;
  /** Optional synchronous host authorization check, repeated before HTTP, page acceptance and result delivery. */
  assertAuthorized?: () => void;
}

export interface GraphqlScan<T> {
  source: string;
  key: string;
  query: string;
  variables?: Record<string, unknown>;
  first?: number;
  maxPages: number;
  /** Select one connection, including connections nested under repository/node. */
  select: (data: unknown) => GraphqlPage<T>;
  refresh?: boolean;
  /** Optional synchronous host authorization check, repeated before HTTP, page acceptance and result delivery. */
  assertAuthorized?: () => void;
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Bound container nesting independently of the HTTP byte and checkpoint size limits.
// This also keeps recursive minimization below the engine's call-stack limit.
const maxSourceJsonDepth = 128;

/** Omit structured identity emails; free-text source content is not sanitized here. */
function minimizeIdentityEmails(
  value: unknown,
  source: string,
  invalidKind: "invalid_response" | "invalid_checkpoint",
  identity = false,
  depth = 0,
): unknown {
  if ((Array.isArray(value) || object(value)) && depth >= maxSourceJsonDepth)
    throw new GithubClientError({ kind: invalidKind }, source);
  if (Array.isArray(value)) {
    const items = value.map((item) => minimizeIdentityEmails(item, source, invalidKind, identity, depth + 1));
    return items.some((item, index) => item !== value[index]) ? items : value;
  }
  if (!object(value)) return value;
  let changed = false;
  const entries = Object.entries(value).flatMap(([key, item]) => {
    // Discarded fields still belong to the input's structural bound.
    const minimized = minimizeIdentityEmails(
      item,
      source,
      invalidKind,
      key === "author" || key === "committer",
      depth + 1,
    );
    if (identity && key === "email") {
      changed = true;
      return [];
    }
    if (minimized !== item) changed = true;
    return [[key, minimized]];
  });
  return changed ? Object.fromEntries(entries) : value;
}

function stripGraphqlStringsAndComments(query: string): string | null {
  if (typeof query !== "string") return null;
  const parts: string[] = [];
  let start = 0;
  let i = 0;
  while (i < query.length) {
    const char = query[i];
    if (char === "#") {
      parts.push(query.slice(start, i), " ");
      i += 1;
      while (i < query.length && query[i] !== "\n" && query[i] !== "\r") i += 1;
      start = i;
    } else if (query.startsWith('"""', i)) {
      parts.push(query.slice(start, i), " ");
      i += 3;
      let closed = false;
      while (i < query.length) {
        // Per GraphQL §2.9.4, only \""" is escaped inside block strings; \\ is not.
        if (query.startsWith('\\"""', i)) {
          i += 4;
          continue;
        }
        if (query.startsWith('"""', i)) {
          i += 3;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) return null;
      start = i;
    } else if (char === '"') {
      parts.push(query.slice(start, i), " ");
      i += 1;
      let closed = false;
      while (i < query.length) {
        const current = query[i];
        if (current === '"') {
          i += 1;
          closed = true;
          break;
        }
        // Single-line GraphQL strings cannot span line terminators.
        if (current === "\n" || current === "\r") return null;
        if (current === "\\") {
          if (i + 1 >= query.length || query[i + 1] === "\n" || query[i + 1] === "\r") return null;
          i += 2;
          continue;
        }
        i += 1;
      }
      if (!closed) return null;
      start = i;
    } else {
      i += 1;
    }
  }
  if (start === 0) return query;
  parts.push(query.slice(start));
  return parts.join("");
}

function readOnlyQuery(query: string): boolean {
  // Remove GraphQL strings and comments before examining operation tokens.
  const tokens = stripGraphqlStringsAndComments(query);
  if (tokens === null) return false;
  return /^\s*(?:query\b|\{)/.test(tokens) && !/\b(?:mutation|subscription)\b/.test(tokens);
}

function checkAuthorization(source: string, check?: () => void): void {
  try {
    check?.();
  } catch {
    throw new GithubClientError({ kind: "unsafe_request" }, source);
  }
}

function serializeRequest(value: unknown, source: string): string {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new Error("Missing JSON request");
    return serialized;
  } catch {
    // Local input conversion cannot become a retryable transport failure or
    // expose a caller's getter/toJSON error through the public client.
    throw new GithubClientError({ kind: "unsafe_request" }, source);
  }
}

/** Read-only, credential-scoped transport. No upstream mutation entry points. */
export class GithubReadClient {
  private readonly origin: URL;
  private readonly options: Required<Omit<GithubClientOptions, "checkpoints" | "token">> &
    Pick<GithubClientOptions, "checkpoints" | "token">;
  private shared = {
    pauses: new Map<string, number>(),
    pauseWrites: new Map<string, Promise<void>>(),
    active: 0,
    waiters: [] as Array<() => void>,
    scans: new Set<string>(),
  };
  private repositoryStore?: RepositoryCheckpointStore;
  private quota: GithubQuotaObservations;

  constructor(options: GithubClientOptions) {
    this.origin = new URL(options.apiOrigin ?? "https://api.github.com");
    if (
      this.origin.protocol !== "https:" ||
      this.origin.username ||
      this.origin.password ||
      this.origin.pathname !== "/" ||
      this.origin.search ||
      this.origin.hash
    ) {
      throw new Error("Configure an HTTPS GitHub API origin without credentials, path, or query");
    }
    this.options = {
      ...options,
      apiOrigin: this.origin.origin,
      graphqlPath: options.graphqlPath ?? "/graphql",
      apiVersion: options.apiVersion ?? "2022-11-28",
      concurrency: options.concurrency ?? 4,
      maxRetries: options.maxRetries ?? 3,
      timeoutMs: options.timeoutMs ?? 30_000,
      maxResponseBytes: options.maxResponseBytes ?? 16 * 1024 * 1024,
      fetch: options.fetch ?? globalThis.fetch,
      now: options.now ?? Date.now,
      sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      random: options.random ?? Math.random,
    };
    for (const name of ["concurrency", "timeoutMs", "maxResponseBytes"] as const) {
      if (!Number.isSafeInteger(this.options[name]) || this.options[name] < 1) throw new RangeError(`Invalid ${name}`);
    }
    if (
      this.options.concurrency > 100 ||
      !Number.isSafeInteger(this.options.maxRetries) ||
      this.options.maxRetries < 0
    ) {
      throw new RangeError("Invalid concurrency or retry bound");
    }
    this.trustedUrl(this.options.graphqlPath, "configuration");
    this.quota = new GithubQuotaObservations(this.options.checkpoints, this.origin.origin, this.options.now);
  }

  /** Protected-host diagnostics only. This reads retained observations without resolving a token or calling GitHub. */
  async readQuota(source: string, assertAuthorized?: () => void): Promise<QuotaDiagnostics> {
    await this.authorize(source, assertAuthorized);
    try {
      return await this.quota.read(source, () => checkAuthorization(source, assertAuthorized));
    } finally {
      await this.authorize(source, assertAuthorized);
    }
  }

  /**
   * Bind retained source bytes to a verified numeric repository identity. Views
   * share the transport's installation quota and concurrency pool. The scope is
   * an explicit host input, never inferred from a URL, token or source label.
   */
  forRepository(repositoryId: number): GithubReadClient {
    if (!Number.isSafeInteger(repositoryId) || repositoryId < 1)
      throw new RangeError("Invalid checkpoint repository identity");
    if (this.repositoryStore) {
      if (this.repositoryStore.repositoryId !== repositoryId)
        throw new Error("Cannot change a repository-bound GitHub client");
      return this;
    }
    const scoped = this.options.checkpoints.forRepository?.(repositoryId);
    if (
      !scoped ||
      scoped.repositoryId !== repositoryId ||
      [scoped.load, scoped.save, scoped.assertActive, scoped.retire].some((method) => typeof method !== "function")
    )
      throw new Error("Repository-scoped checkpoint storage is required");
    const view = new GithubReadClient({
      ...this.options,
      checkpoints: {
        // A quota pause belongs to the installation/account, including when one
        // repository is retired. It contains no retained response or scan bytes.
        load: (key) => (key.startsWith("pause:") ? this.options.checkpoints.load(key) : scoped.load(key)),
        save: (key, value) =>
          key.startsWith("pause:") ? this.options.checkpoints.save(key, value) : scoped.save(key, value),
      },
    });
    view.shared = this.shared;
    // Quota metadata and its write queue belong to the original source pool;
    // repository payload retirement must not erase a sibling's observation.
    view.quota = this.quota;
    view.repositoryStore = scoped;
    return view;
  }

  /** Privileged host operation; retires only this store's scoped checkpoint payloads. */
  async retireRepositoryCheckpoints(
    repositoryId: number,
    binding: Parameters<RepositoryCheckpointStore["retire"]>[0],
  ): ReturnType<RepositoryCheckpointStore["retire"]> {
    const view = this.forRepository(repositoryId);
    return view.repositoryStore!.retire(binding);
  }

  private async authorize(source: string, check?: () => void): Promise<void> {
    checkAuthorization(source, check);
    if (this.repositoryStore) {
      try {
        await this.repositoryStore.assertActive();
      } catch {
        // Marker corruption, unreadable authority and retirement all fail closed
        // without exposing private filesystem details or retrying the source.
        throw new GithubClientError({ kind: "unsafe_request" }, source);
      }
    }
    checkAuthorization(source, check);
  }

  private checkpointHash(values: unknown[]): string {
    return hash(this.repositoryStore ? [this.repositoryStore.repositoryId, ...values] : values);
  }

  private trustedUrl(raw: string, source: string): string {
    let url: URL;
    try {
      url = new URL(raw, this.origin);
    } catch {
      throw new GithubClientError({ kind: "unsafe_request" }, source);
    }
    if (url.protocol !== "https:" || url.origin !== this.origin.origin || url.username || url.password || url.hash) {
      throw new GithubClientError({ kind: "unsafe_request" }, source);
    }
    return url.toString();
  }

  private async acquire(): Promise<() => void> {
    if (this.shared.active >= this.options.concurrency)
      await new Promise<void>((resolve) => this.shared.waiters.push(resolve));
    else this.shared.active += 1;
    return () => {
      const next = this.shared.waiters.shift();
      if (next) next();
      else this.shared.active -= 1;
    };
  }

  private async pause(source: string, until: number): Promise<void> {
    const next = Math.max(this.shared.pauses.get(source) ?? 0, until);
    this.shared.pauses.set(source, next);
    // Concurrent responses must not persist an older, shorter pause after a
    // newer one. Serialize source writes and read the latest deadline at save.
    const previous = this.shared.pauseWrites.get(source) ?? Promise.resolve();
    const write = previous
      .catch(() => undefined)
      .then(() =>
        this.options.checkpoints.save(`pause:${hash(source)}`, { version: 1, until: this.shared.pauses.get(source)! }),
      );
    this.shared.pauseWrites.set(source, write);
    await write;
  }

  private async wait(source: string, assertAuthorized?: () => void): Promise<void> {
    await this.authorize(source, assertAuthorized);
    while ((this.shared.pauses.get(source) ?? 0) > this.options.now()) {
      // Timer values above signed 32-bit overflow in Node. Recheck after chunks.
      await this.options.sleep(Math.min(60_000, this.shared.pauses.get(source)! - this.options.now()));
      await this.authorize(source, assertAuthorized);
    }
  }

  private async body(response: Response, source: string): Promise<unknown> {
    if (!response.body) throw new GithubClientError({ kind: "invalid_response" }, source);
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const item = await reader.read();
        if (item.done) break;
        length += item.value.byteLength;
        if (length > this.options.maxResponseBytes) throw new GithubClientError({ kind: "invalid_response" }, source);
        chunks.push(item.value);
      }
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      // Damaged source bytes must not become replacement characters in stored identities.
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
    } catch (error) {
      if (error instanceof GithubClientError) throw error;
      if (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name)) {
        throw new GithubClientError({ kind: "transient_failure", visibility: "unknown" }, source);
      }
      throw new GithubClientError({ kind: "invalid_response" }, source);
    } finally {
      // Cancellation closes the reader immediately; its transport cleanup hook
      // may settle later. It must not hold the request slot or replace the error.
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }

  private async request(
    source: string,
    rawUrl: string,
    query?: string,
    assertAuthorized?: () => void,
  ): Promise<{ body: unknown; link: string | null }> {
    const authorize = () => this.authorize(source, assertAuthorized);
    await authorize();
    const url = this.trustedUrl(rawUrl, source);
    const persistedPause = await this.options.checkpoints.load(`pause:${hash(source)}`);
    await authorize();
    if (persistedPause !== undefined) {
      if (
        !object(persistedPause) ||
        persistedPause.version !== 1 ||
        typeof persistedPause.until !== "number" ||
        !Number.isFinite(persistedPause.until)
      ) {
        throw new GithubClientError({ kind: "invalid_checkpoint" }, source);
      }
      this.shared.pauses.set(source, Math.max(this.shared.pauses.get(source) ?? 0, persistedPause.until));
    }
    const cacheKey = `http:${this.checkpointHash([source, this.options.apiVersion, url])}`;
    const cached = query ? undefined : await this.options.checkpoints.load(cacheKey);
    await authorize();
    if (
      cached !== undefined &&
      (!object(cached) ||
        cached.version !== 1 ||
        typeof cached.etag !== "string" ||
        !(cached.link === null || typeof cached.link === "string") ||
        !("body" in cached))
    ) {
      throw new GithubClientError({ kind: "invalid_checkpoint" }, source);
    }
    const cache = cached as CachedResponse | undefined;
    if (cache) {
      const body = minimizeIdentityEmails(cache.body, source, "invalid_checkpoint");
      if (body !== cache.body) {
        cache.body = body;
        // Migrate legacy values before any request or conditional cache reuse.
        await this.options.checkpoints.save(cacheKey, cache);
        await authorize();
      }
    }
    for (let attempt = 0; ; attempt += 1) {
      await this.wait(source, assertAuthorized);
      await authorize();
      const release = await this.acquire();
      let outcome: EndpointOutcome | undefined;
      let response: Response | undefined;
      try {
        await authorize();
        // Another request may have paused this source while this one queued.
        if ((this.shared.pauses.get(source) ?? 0) > this.options.now()) {
          attempt -= 1;
          continue;
        }
        const headers = new Headers({
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": this.options.apiVersion,
          "User-Agent": "pick-your-ai-leaderboard",
        });
        const token = await this.options.token(source);
        if (token) headers.set("Authorization", `Bearer ${token}`);
        if (cache) headers.set("If-None-Match", cache.etag);
        if (query) headers.set("Content-Type", "application/json");
        // Recheck after checkpoint, quota, concurrency and token awaits, on every retry.
        await authorize();
        // A sibling can establish a pause while token or durable authority work awaits.
        if ((this.shared.pauses.get(source) ?? 0) > this.options.now()) {
          attempt -= 1;
          continue;
        }
        response = await this.options.fetch(url, {
          method: query ? "POST" : "GET",
          headers,
          redirect: "manual",
          signal: AbortSignal.timeout(this.options.timeoutMs),
          ...(query ? { body: query } : {}),
        });
        // Access can change while fetch is pending, before any response is consumed.
        await authorize();
        if (response.status >= 300 && response.status < 400 && response.status !== 304) {
          throw new GithubClientError({ kind: "unsafe_request" }, source);
        }
        // Retain only bounded numeric quota observations, including conditional
        // and error responses. Failed telemetry retention does not retry HTTP.
        await this.quota.observe(source, response, () => checkAuthorization(source, assertAuthorized), authorize);
        await authorize();
        // Conditional 304 responses still carry quota state. Observe it before
        // returning a cached representation, just as for a fresh HTTP 200.
        if ((response.ok || response.status === 304) && response.headers.get("x-ratelimit-remaining") === "0") {
          const reset = Number(response.headers.get("x-ratelimit-reset")) * 1000;
          await this.pause(
            source,
            Number.isFinite(reset) && reset > this.options.now() ? reset : this.options.now() + 60_000,
          );
        }
        await authorize();
        if (response.status === 304) {
          await authorize();
          if (!cache) throw new GithubClientError({ kind: "invalid_response" }, source);
          return { body: cache.body, link: cache.link };
        }
        let body: unknown;
        try {
          body = minimizeIdentityEmails(await this.body(response, source), source, "invalid_response");
        } catch (error) {
          // Error responses may be empty/non-JSON (for example proxy outages).
          // Their HTTP status still determines authorization/retry behavior.
          if (response.ok) throw error;
          body = {};
        }
        await authorize();
        if (response.ok && !(query && object(body) && Array.isArray(body.errors) && body.errors.length)) {
          const link = response.headers.get("link");
          if (!query && response.headers.get("etag")) {
            await this.options.checkpoints.save(cacheKey, {
              version: 1,
              etag: response.headers.get("etag"),
              body,
              link,
            });
          }
          await authorize();
          return { body, link };
        }
        const errors = object(body) && Array.isArray(body.errors) ? body.errors : [];
        const rateError = errors.some(
          (error) =>
            object(error) &&
            (error.type === "RATE_LIMITED" || (object(error.extensions) && error.extensions.code === "RATE_LIMITED")),
        );
        const hasErrorType = (type: string) =>
          errors.some(
            (error) =>
              object(error) && (error.type === type || (object(error.extensions) && error.extensions.code === type)),
          );
        const message = object(body) && typeof body.message === "string" ? body.message : rateError ? "rate limit" : "";
        const graphqlStatus = hasErrorType("FORBIDDEN")
          ? 403
          : hasErrorType("NOT_FOUND")
            ? 404
            : hasErrorType("UNAUTHENTICATED")
              ? 401
              : undefined;
        outcome = classifyGithubFailure({
          status: rateError ? 429 : (graphqlStatus ?? response.status),
          headers: response.headers,
          message,
          now: new Date(this.options.now()),
        });
        if (response.ok && !rateError && graphqlStatus === undefined)
          throw new GithubClientError({ kind: "invalid_response" }, source);
      } catch (error) {
        // Revocation takes precedence when an awaited transport/body operation
        // rejects, just as it does when that operation returns a response.
        await authorize();
        // Capacity is a local storage boundary; a new HTTP attempt cannot fix it.
        if (error instanceof CheckpointLimitError) throw error;
        if (error instanceof GithubClientError) {
          if (error.outcome.kind !== "transient_failure") throw error;
          outcome = error.outcome;
        } else {
          // Do not expose payloads, tokens or URLs through raw transport errors.
          outcome = { kind: "transient_failure", visibility: "unknown" };
        }
      } finally {
        // Rejected headers can leave an unread stream. Cleanup must not keep a
        // request slot occupied if an injected transport has a slow cancel hook.
        if (response?.body && !response.body.locked) void response.body.cancel().catch(() => undefined);
        release();
      }
      if (!outcome) throw new GithubClientError({ kind: "invalid_response" }, source);
      const retryable = outcome.kind === "rate_limited" || outcome.kind === "transient_failure";
      if (retryable) {
        const jitter = Math.floor(Math.max(0, Math.min(1, this.options.random())) * 1000);
        const backoff = Math.min(60_000, 1000 * 2 ** Math.min(attempt, 6));
        const retryAt =
          outcome.kind === "rate_limited"
            ? Math.max(this.options.now() + backoff, Date.parse(outcome.retryAt))
            : this.options.now() + backoff;
        await this.pause(source, retryAt + jitter);
        await authorize();
      }
      if (!retryable || attempt >= this.options.maxRetries) throw new GithubClientError(outcome, source);
    }
  }

  async rest<T = unknown>(source: string, url: string, assertAuthorized?: () => void): Promise<T> {
    try {
      const { body } = await this.request(source, url, undefined, assertAuthorized);
      return body as T;
    } finally {
      await this.authorize(source, assertAuthorized);
    }
  }

  async graphql<T = unknown>(
    source: string,
    query: string,
    variables: Record<string, unknown> = {},
    assertAuthorized?: () => void,
  ): Promise<T> {
    if (!readOnlyQuery(query)) throw new GithubClientError({ kind: "unsafe_request" }, source);
    try {
      // Capture wire bytes before any await, including token preparation. Every
      // retry sends the same data while authorization remains a live check.
      const requestBody = serializeRequest({ query, variables }, source);
      const { body } = await this.request(source, this.options.graphqlPath, requestBody, assertAuthorized);
      if (!object(body) || !("data" in body) || body.data === null)
        throw new GithubClientError({ kind: "invalid_response" }, source);
      return body.data as T;
    } finally {
      await this.authorize(source, assertAuthorized);
    }
  }

  private async scan<T>(
    source: string,
    key: string,
    fingerprint: string,
    start: string,
    maxPages: number,
    refresh: boolean | undefined,
    fetchPage: (next: string) => Promise<{ items: readonly T[]; next: string | null }>,
    assertAuthorized?: () => void,
  ): Promise<T[]> {
    if (!Number.isSafeInteger(maxPages) || maxPages < 1)
      throw new RangeError("maxPages must be a positive safe integer");
    await this.authorize(source, assertAuthorized);
    const storageKey = `scan:${this.checkpointHash([source, key])}`;
    if (this.shared.scans.has(storageKey)) throw new Error("A scan with this source/key is already running");
    this.shared.scans.add(storageKey);
    try {
      const loaded = refresh ? undefined : await this.options.checkpoints.load(storageKey);
      await this.authorize(source, assertAuthorized);
      if (
        loaded !== undefined &&
        (!object(loaded) ||
          loaded.version !== 1 ||
          loaded.fingerprint !== fingerprint ||
          !Array.isArray(loaded.visited) ||
          !loaded.visited.every((value) => typeof value === "string") ||
          !Array.isArray(loaded.items) ||
          typeof loaded.complete !== "boolean" ||
          !(loaded.next === null || typeof loaded.next === "string") ||
          loaded.complete !== (loaded.next === null))
      ) {
        throw new GithubClientError({ kind: "invalid_checkpoint" }, source);
      }
      const state: ScanCheckpoint = (loaded as unknown as ScanCheckpoint) ?? {
        version: 1,
        fingerprint,
        next: start,
        visited: [],
        items: [],
        complete: false,
      };
      const items = minimizeIdentityEmails(state.items, source, "invalid_checkpoint") as unknown[];
      if (items !== state.items) {
        state.items = items;
        // Completed and interrupted legacy scans both migrate before reuse.
        await this.options.checkpoints.save(storageKey, state);
      }
      while (state.next !== null) {
        await this.authorize(source, assertAuthorized);
        if (state.visited.length >= maxPages)
          throw new Error("Source pagination exceeded maxPages; checkpoint retained");
        if (state.visited.includes(state.next))
          throw new Error("Source pagination repeated a page; checkpoint retained");
        const next = state.next;
        const page = await fetchPage(next);
        await this.authorize(source, assertAuthorized);
        if (!Array.isArray(page.items)) throw new GithubClientError({ kind: "invalid_response" }, source);
        // Validate indexed values, then validate the materialized iterator output
        // before mutating accepted scan state. An iterator can yield other values.
        minimizeIdentityEmails(page.items, source, "invalid_response");
        // Indexed minimization can copy the array and discard its custom iterator.
        const pageItems = minimizeIdentityEmails([...page.items], source, "invalid_response") as unknown[];
        for (let index = 0; index < pageItems.length; index += 1) state.items.push(pageItems[index]);
        state.visited.push(next);
        state.next = page.next;
        state.complete = page.next === null;
        // Commit only fully validated pages. Retrying a failed save is safe:
        // callers receive results only after the durable checkpoint succeeds.
        await this.options.checkpoints.save(storageKey, state);
      }
      return state.items as T[];
    } finally {
      this.shared.scans.delete(storageKey);
      await this.authorize(source, assertAuthorized);
    }
  }

  async scanRest<T>(options: RestScan<T>): Promise<T[]> {
    const { source, key, url, maxPages, refresh, select, assertAuthorized } = options;
    const initialUrl = this.trustedUrl(url, source);
    const fingerprint = hash(["rest/v1", initialUrl, this.options.apiVersion, key]);
    return this.scan(
      source,
      key,
      fingerprint,
      initialUrl,
      maxPages,
      refresh,
      async (url) => {
        const page = await this.request(source, url, undefined, assertAuthorized);
        await this.authorize(source, assertAuthorized);
        const link = nextRestLink(page.link);
        return { items: select.call(options, page.body), next: link ? this.trustedUrl(link, source) : null };
      },
      assertAuthorized,
    );
  }

  async scanGraphql<T>(options: GraphqlScan<T>): Promise<T[]> {
    const {
      source,
      key,
      query,
      variables: inputVariables,
      first: pageSize,
      maxPages,
      refresh,
      select,
      assertAuthorized,
    } = options;
    const first = pageSize ?? 100;
    if (!Number.isInteger(first) || first < 1 || first > 100)
      throw new RangeError("GraphQL first must be 1 through 100");
    if (inputVariables && ("first" in inputVariables || "after" in inputVariables))
      throw new Error("first and after are managed scan variables");
    let variables: Record<string, unknown>;
    try {
      // Match JSON wire conversion once, including nested toJSON/Date values,
      // without retaining mutable caller data or hooks between pages. The
      // wrapper preserves the same conversion key as a GraphQL request.
      const snapshot: unknown = JSON.parse(serializeRequest({ variables: inputVariables ?? {} }, source));
      if (
        !object(snapshot) ||
        !object(snapshot.variables) ||
        "first" in snapshot.variables ||
        "after" in snapshot.variables
      )
        throw new GithubClientError({ kind: "unsafe_request" }, source);
      variables = snapshot.variables;
    } catch (error) {
      // Keep rejection subject to current host and repository authority even
      // though no scan/checkpoint/request has started for this local failure.
      await this.authorize(source, assertAuthorized);
      throw error;
    }
    const fingerprint = hash([
      "graphql/v1",
      this.options.apiOrigin,
      this.options.graphqlPath,
      this.options.apiVersion,
      query,
      variables,
      first,
      key,
    ]);
    return this.scan(
      source,
      key,
      fingerprint,
      "",
      maxPages,
      refresh,
      async (cursor) => {
        const data = await this.graphql(
          source,
          query,
          {
            ...variables,
            first,
            after: cursor || null,
          },
          assertAuthorized,
        );
        await this.authorize(source, assertAuthorized);
        const page = select.call(options, data);
        if (
          !object(page) ||
          page.errors?.length ||
          !object(page.pageInfo) ||
          typeof page.pageInfo.hasNextPage !== "boolean" ||
          !(page.pageInfo.endCursor === null || typeof page.pageInfo.endCursor === "string") ||
          (page.pageInfo.hasNextPage && !page.pageInfo.endCursor)
        )
          throw new GithubClientError({ kind: "invalid_response" }, source);
        return { items: page.nodes, next: page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null };
      },
      assertAuthorized,
    );
  }

  /** Each parent gets its own durable child cursor; parent cursors never substitute for child cursors. */
  async scanNestedGraphql<P, T>(
    parents: readonly P[],
    child: (parent: P) => GraphqlScan<T>,
  ): Promise<Array<{ parent: P; items: T[] }>> {
    const result: Array<{ parent: P; items: T[] }> = new Array(parents.length);
    const authorizations: Array<{ source: string; assertAuthorized: (() => void) | undefined }> = [];
    let index = 0;
    const worker = async () => {
      while (index < parents.length) {
        const current = index++;
        const parent = parents[current]!;
        const options = child(parent);
        authorizations.push({ source: options.source, assertAuthorized: options.assertAuthorized });
        result[current] = { parent, items: await this.scanGraphql(options) };
      }
    };
    const settled = await Promise.allSettled(
      Array.from({ length: Math.min(this.options.concurrency, parents.length) }, worker),
    );
    const failure = settled.find((outcome) => outcome.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
    // An earlier child can lose access while a later child is still pending.
    for (const authorization of authorizations)
      await this.authorize(authorization.source, authorization.assertAuthorized);
    // A later marker read can yield after an earlier child's host policy check.
    // Finish without another await so every captured policy guards this result.
    for (const authorization of authorizations)
      checkAuthorization(authorization.source, authorization.assertAuthorized);
    return result;
  }
}
