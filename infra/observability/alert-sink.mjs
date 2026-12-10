/**
 * Approved HTTP webhook and email alert sink adapters for OperationalMonitor.
 *
 * Security & privacy invariants (docs/OPERATIONS_PLAN.md):
 *   - Accepts ONLY fixed-field monitor events (sourceKey is SHA-256 hex, never raw names).
 *   - Scrubs and fails closed if any URI (http/https/postgres/etc.), email address,
 *     raw credential/token, or PEM key would enter the outbound alert payload.
 *   - Never fabricates delivery: returns `{ accepted: true, id }` ONLY when the remote
 *     destination returns 2xx (or email transport accepts) with an explicit alert receipt ID.
 */

export const ALERT_SCHEMA_VERSION = "leaderboard-alert/v1";

const ALLOWED_STAGES = new Set(["collection", "normalization", "publication", "recovery", "read"]);
const ALLOWED_CODES = new Set([
  "source_unavailable",
  "permission_revoked",
  "schema_changed",
  "publication_failed",
  "restore_failed",
]);
const RECEIPT_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
const SOURCE_KEY_RE = /^[a-f0-9]{64}$/;
const BOUNDED_TOKEN_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
const ENV_LABEL_RE = /^[a-z0-9_-]{1,32}$/;
const SERVICE_LABEL_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const PLACEHOLDER_RE = /REPLACE_FROM_SECRET_MANAGER|REPLACE_WITH_|CHANGE_ME|PENDING_|UNAPPROVED|TODO_/i;
const SIMPLE_EMAIL_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,63}$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);

// Global regexes for scrubbing text; non-global counterparts for stateless `.test()` checks.
const URI_REPLACE_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
const URI_TEST_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/i;
const EMAIL_REPLACE_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const EMAIL_TEST_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
const SECRET_REPLACE_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|Bearer\s+[A-Za-z0-9._~+/-]{12,}=*|Basic\s+[A-Za-z0-9+/=]{12,}/gi;
const SECRET_TEST_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|Bearer\s+[A-Za-z0-9._~+/-]{12,}=*|Basic\s+[A-Za-z0-9+/=]{12,}/i;
const UNSAFE_CTRL_RE = /[\r\n\u0000-\u001f\u007f]/;

export class AlertSinkError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "AlertSinkError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new AlertSinkError(code, message);
}

/**
 * Redacts URIs (HTTP/HTTPS/PostgreSQL/etc.), emails, bearer/GitHub/JWT tokens, and private keys
 * from free text while keeping fixed operational guidance readable.
 */
export function redactAlertText(text, maxLength = 500) {
  if (typeof text !== "string") return "";
  const cleaned = text
    .replace(SECRET_REPLACE_RE, "[REDACTED]")
    .replace(URI_REPLACE_RE, "[REDACTED_URL]")
    .replace(EMAIL_REPLACE_RE, "[REDACTED_EMAIL]")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, maxLength);
}

/**
 * Validates and projects an OperationalMonitor event into a fixed, PII-free, secret-free
 * wire payload. Rejects unknown stages/codes or non-hashed source identities.
 */
export function sanitizeAlertPayload(event, { environment = "production", service = "pick-your-ai-leaderboard" } = {}) {
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    fail("invalid_alert_event", "Alert event must be an object");
  }
  if (!Number.isSafeInteger(event.at) || event.at < 0) {
    fail("invalid_alert_event", "Alert timestamp must be a non-negative integer");
  }
  if (typeof event.sourceKey !== "string" || !SOURCE_KEY_RE.test(event.sourceKey)) {
    fail("invalid_alert_event", "Alert sourceKey must be a 64-char SHA-256 hex digest");
  }
  if (typeof event.stage !== "string" || !ALLOWED_STAGES.has(event.stage)) {
    fail("invalid_alert_event", "Alert stage is invalid");
  }
  if (event.state !== "failure") {
    fail("invalid_alert_event", "Alert state must be failure");
  }
  if (typeof event.code !== "string" || !ALLOWED_CODES.has(event.code)) {
    fail("invalid_alert_event", "Alert code is invalid");
  }
  if (typeof event.traceId !== "string" || !BOUNDED_TOKEN_RE.test(event.traceId)) {
    fail("invalid_alert_event", "Alert traceId is invalid");
  }
  const revision = event.revision ?? null;
  if (revision !== null && (typeof revision !== "string" || !BOUNDED_TOKEN_RE.test(revision))) {
    fail("invalid_alert_event", "Alert revision is invalid");
  }
  if (typeof environment !== "string" || !ENV_LABEL_RE.test(environment)) {
    fail("invalid_alert_config", "Alert environment label is invalid");
  }
  if (typeof service !== "string" || !SERVICE_LABEL_RE.test(service)) {
    fail("invalid_alert_config", "Alert service label is invalid");
  }

  const message = redactAlertText(typeof event.message === "string" ? event.message : event.code, 400);
  const payload = Object.freeze({
    schemaVersion: ALERT_SCHEMA_VERSION,
    service,
    environment,
    at: new Date(event.at).toISOString(),
    sourceKey: event.sourceKey,
    stage: event.stage,
    state: "failure",
    code: event.code,
    traceId: event.traceId,
    revision,
    message,
  });

  // Final defense-in-depth scan using stateless non-global regexes.
  const serialized = JSON.stringify(payload);
  if (URI_TEST_RE.test(serialized) || EMAIL_TEST_RE.test(serialized) || SECRET_TEST_RE.test(serialized)) {
    fail("redaction_failed", "Alert payload failed final PII/secret redaction check");
  }

  return payload;
}

export function validateAlertEndpointUrl(rawUrl, { allowLoopbackHttp = false } = {}) {
  if (typeof rawUrl !== "string" || !rawUrl.trim() || PLACEHOLDER_RE.test(rawUrl)) {
    fail("invalid_alert_endpoint", "Alert endpoint URL is missing or placeholder");
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    fail("invalid_alert_endpoint", "Alert endpoint URL must be a valid URL");
  }
  if (parsed.username || parsed.password || parsed.hash) {
    fail("invalid_alert_endpoint", "Alert endpoint URL must not include embedded credentials or fragments");
  }
  if (parsed.protocol === "https:") {
    return parsed.href;
  }
  if (allowLoopbackHttp && parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname)) {
    return parsed.href;
  }
  fail("invalid_alert_endpoint", "Alert endpoint URL must use HTTPS");
}

async function readBoundedResponseText(response, maxBytes = 16_384) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      total += item.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return "";
      }
      chunks.push(item.value);
    }
    if (total === 0) return "";
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(merged);
  } catch {
    return "";
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function extractReceiptId(bodyText, headers) {
  if (bodyText && bodyText.trim()) {
    try {
      const parsed = JSON.parse(bodyText);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const candidate = parsed.receiptId ?? parsed.id ?? parsed.messageId;
        if (typeof candidate === "string" && RECEIPT_ID_RE.test(candidate)) {
          return candidate;
        }
      }
    } catch {
      // Fall back to explicit alert acknowledgement headers if response body is non-JSON.
    }
  }
  // Only accept explicit alert delivery receipt headers (never generic proxy x-request-id).
  for (const headerName of ["x-alert-receipt-id", "x-delivery-id"]) {
    const value = headers.get(headerName)?.trim();
    if (value && RECEIPT_ID_RE.test(value)) {
      return value;
    }
  }
  return null;
}

/**
 * Builds an approved webhook or email alert sink function compatible with `OperationalMonitor`'s
 * `sink` callback: `(event) => Promise<{ accepted: true, id: string } | { accepted: false }>`.
 */
export function createAlertSink({
  kind = "webhook",
  endpointUrl,
  authToken,
  fromAddress,
  toAddress,
  subjectPrefix = "[leaderboard-alert]",
  environment = "production",
  service = "pick-your-ai-leaderboard",
  sendEmail,
  fetchImpl = globalThis.fetch,
  timeoutMs = 10_000,
  allowLoopbackHttp = false,
} = {}) {
  if (kind !== "webhook" && kind !== "email") {
    fail("invalid_alert_kind", 'Alert sink kind must be "webhook" or "email"');
  }
  if (typeof environment !== "string" || !ENV_LABEL_RE.test(environment)) {
    fail("invalid_alert_config", "Alert environment label must match [a-z0-9_-]{1,32}");
  }
  if (typeof service !== "string" || !SERVICE_LABEL_RE.test(service)) {
    fail("invalid_alert_config", "Alert service label must match [A-Za-z0-9_.-]{1,64}");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 30_000) {
    fail("invalid_alert_config", "Alert sink timeoutMs must be between 500 and 30000");
  }
  if (authToken !== undefined && authToken !== "") {
    if (
      typeof authToken !== "string" ||
      authToken.length < 16 ||
      authToken.length > 4096 ||
      UNSAFE_CTRL_RE.test(authToken) ||
      PLACEHOLDER_RE.test(authToken)
    ) {
      fail("invalid_alert_token", "Alert sink authToken is invalid or placeholder");
    }
  }

  if (kind === "webhook") {
    const safeUrl = validateAlertEndpointUrl(endpointUrl, { allowLoopbackHttp });
    if (typeof fetchImpl !== "function") {
      fail("invalid_alert_config", "Fetch implementation is required for webhook alert sink");
    }
    return async function deliverWebhookAlert(event) {
      const payload = sanitizeAlertPayload(event, { environment, service });
      const body = JSON.stringify(payload);
      const headers = {
        "Content-Type": "application/json; charset=utf-8",
        Accept: "application/json",
        "User-Agent": "pick-your-ai-leaderboard-alerts/1.0",
        "X-Leaderboard-Alert-Trace": payload.traceId,
        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
      };
      let response;
      try {
        response = await fetchImpl(safeUrl, {
          method: "POST",
          headers,
          body,
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        return { accepted: false };
      }
      const text = await readBoundedResponseText(response);
      if (!response.ok) {
        return { accepted: false };
      }
      const receiptId = extractReceiptId(text, response.headers);
      if (!receiptId) {
        return { accepted: false };
      }
      return { accepted: true, id: receiptId };
    };
  }

  if (typeof fromAddress !== "string" || !SIMPLE_EMAIL_RE.test(fromAddress) || PLACEHOLDER_RE.test(fromAddress)) {
    fail("invalid_alert_email", "Email alert sink requires a valid non-placeholder fromAddress");
  }
  if (typeof toAddress !== "string" || !SIMPLE_EMAIL_RE.test(toAddress) || PLACEHOLDER_RE.test(toAddress)) {
    fail("invalid_alert_email", "Email alert sink requires a valid non-placeholder toAddress");
  }
  const safePrefix = redactAlertText(subjectPrefix, 64) || "[leaderboard-alert]";
  const safeRelayUrl = endpointUrl ? validateAlertEndpointUrl(endpointUrl, { allowLoopbackHttp }) : null;
  if (typeof sendEmail !== "function") {
    if (!safeRelayUrl) {
      fail("invalid_alert_config", "Email alert sink requires either sendEmail transport or HTTPS relay endpointUrl");
    }
    if (typeof fetchImpl !== "function") {
      fail("invalid_alert_config", "Fetch implementation is required for email relay alert sink");
    }
  }

  return async function deliverEmailAlert(event) {
    const payload = sanitizeAlertPayload(event, { environment, service });
    const subject = `${safePrefix} ${payload.environment} ${payload.stage} ${payload.code} (${payload.traceId})`;
    const text = [
      `Service: ${payload.service} (${payload.environment})`,
      `Stage: ${payload.stage}`,
      `Code: ${payload.code}`,
      `SourceKey: ${payload.sourceKey}`,
      `Revision: ${payload.revision ?? "none"}`,
      `TraceId: ${payload.traceId}`,
      `At: ${payload.at}`,
      `Message: ${payload.message}`,
    ].join("\n");

    if (typeof sendEmail === "function") {
      try {
        const result = await sendEmail({
          from: fromAddress,
          to: toAddress,
          subject,
          text,
          headers: { "X-Leaderboard-Alert-Trace": payload.traceId },
        });
        if (result && result.accepted === true && typeof result.id === "string" && RECEIPT_ID_RE.test(result.id)) {
          return { accepted: true, id: result.id };
        }
        return { accepted: false };
      } catch {
        return { accepted: false };
      }
    }

    let response;
    try {
      response = await fetchImpl(safeRelayUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          Accept: "application/json",
          "User-Agent": "pick-your-ai-leaderboard-alerts/1.0",
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        },
        body: JSON.stringify({ from: fromAddress, to: toAddress, subject, text, alert: payload }),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return { accepted: false };
    }
    const respText = await readBoundedResponseText(response);
    if (!response.ok) return { accepted: false };
    const receiptId = extractReceiptId(respText, response.headers);
    return receiptId ? { accepted: true, id: receiptId } : { accepted: false };
  };
}
