const relativeServicePath = /^(?:\/)?[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\/?$/;

export const allowedProductionViteEnvKeys = new Set([
  "VITE_PUBLIC_API_BASE",
  "VITE_PUBLIC_CONTROLS_BASE",
  "VITE_UI_MODE",
  "VITE_ALLOW_INDEXING",
]);

export const builtinViteEnvKeys = new Set(["BASE_URL", "MODE", "DEV", "PROD", "SSR"]);

function validateServiceBase(raw: string, envName: string): { value: string; origin: string | null } {
  // Relative paths resolve against the document origin in the public API client.
  if (relativeServicePath.test(raw)) return { value: raw, origin: null };
  const invalid = () =>
    new Error(
      `Invalid ${envName}: use an API path or an explicit HTTPS URL with a DNS/IPv4 host, ` +
        "a plain API path, and no credentials, query, fragment or backslashes. Use a relative path for same-origin HTTP development.",
    );
  if (!/^https:\/\/[^/]/i.test(raw) || /[\u0000-\u0020\u007f\\?#]/.test(raw)) throw invalid();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid();
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^[a-z0-9.-]+$/i.test(url.hostname) ||
    url.hostname.startsWith(".") ||
    url.hostname.endsWith(".") ||
    url.hostname.includes("..") ||
    !/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\/?$/.test(url.pathname)
  ) {
    throw invalid();
  }
  // Only the parsed origin is a policy source. Paths and arbitrary env text never are.
  return { value: raw, origin: url.origin };
}

/** Bind public reads to the same non-secret API configuration baked into the app. */
export function documentPolicyForApiBase(raw = "/api/v1"): string {
  const value = raw || "/api/v1";
  const parsed = validateServiceBase(value, "VITE_PUBLIC_API_BASE");
  const connection = parsed.origin ? `'self' ${parsed.origin}` : "'self'";
  // Development HMR is deliberately outside this production policy.
  return [
    "default-src 'none'",
    "script-src 'self'",
    "script-src-attr 'none'",
    "style-src 'self'",
    "img-src 'none'",
    "font-src 'self'",
    `connect-src ${connection}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-src 'none'",
    "worker-src 'none'",
  ].join("; ");
}

/** Validate optional production controls endpoint configuration (defaults to same-origin /controls). */
export function resolveProductionControlsBase(raw: string | undefined): string {
  if (raw === undefined) return "/controls";
  if (raw === "") return "";
  return validateServiceBase(raw, "VITE_PUBLIC_CONTROLS_BASE").value;
}

/** Strict boolean gate for omitting `<meta name="robots" content="noindex" />` in production builds. */
export function resolveAllowIndexing(raw: string | undefined): boolean {
  if (raw === undefined || raw === "" || raw === "0") return false;
  if (raw === "1") return true;
  throw new Error(`Invalid VITE_ALLOW_INDEXING: expected "0" or "1", got "${raw}"`);
}

/** Production builds must never default to synthetic prototype mode. */
export function assertProductionUiMode(raw: string | undefined): void {
  if (raw === undefined || raw === "" || raw === "api") return;
  if (raw.trim().toLowerCase() === "prototype") {
    throw new Error('Invalid VITE_UI_MODE: "prototype" is not allowed in production builds');
  }
  throw new Error(`Invalid VITE_UI_MODE: expected "api" or unset in production builds, got "${raw}"`);
}

/** Reject unexpected client env keys so credentials or private flags cannot leak into bundles. */
export function assertAllowedProductionViteEnvKeys(env: Record<string, string | undefined>): void {
  for (const key of Object.keys(env)) {
    if (!builtinViteEnvKeys.has(key) && !allowedProductionViteEnvKeys.has(key)) {
      throw new Error(
        `Disallowed build environment variable "${key}": only non-secret public build flags ` +
          `(${[...allowedProductionViteEnvKeys].join(", ")}) may enter the frontend bundle.`,
      );
    }
  }
}

export interface ProductionBuildPolicy {
  policy: string;
  apiBase: string;
  controlsBase: string;
  controlsEnabled: boolean;
  indexingAllowed: boolean;
}

/** Validate and resolve all non-secret production build variables before emitting any release artifact. */
export function validateProductionBuildEnv(env: Record<string, string | undefined>): ProductionBuildPolicy {
  assertAllowedProductionViteEnvKeys(env);
  assertProductionUiMode(env.VITE_UI_MODE);
  const apiBase = env.VITE_PUBLIC_API_BASE || "/api/v1";
  const policy = documentPolicyForApiBase(apiBase);
  const controlsBase = resolveProductionControlsBase(env.VITE_PUBLIC_CONTROLS_BASE);
  const indexingAllowed = resolveAllowIndexing(env.VITE_ALLOW_INDEXING);
  return {
    policy,
    apiBase,
    controlsBase,
    controlsEnabled: controlsBase.length > 0,
    indexingAllowed,
  };
}

export const documentPolicy = documentPolicyForApiBase();

// The full policy is baked into index.html. A later preview/host environment must
// not replace its connect-src with a different build configuration. These header-
// only restrictions compose with that meta policy; frame-ancestors cannot be meta.
export const documentHeaders = {
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};
