/**
 * Fail-closed configuration, secret, and filesystem permission loader for the unified
 * single-process Pick Your AI Leaderboard production host (issue #48).
 */
import { createHash, createPrivateKey } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { validateProductionDatabaseUrl } from "../db/migrate-production.mjs";
import { validateAlertEndpointUrl } from "../observability/alert-sink.mjs";
import { validateReconciliationPolicy } from "../../apps/pipeline/src/reconciliation-plan.mjs";
import { publicScopeFromTemplate, validatePublicationPeriods } from "../../apps/pipeline/src/publication-windows.mjs";

export const HOST_CONFIG_SCHEMA_VERSION = "leaderboard-host-config/v1";
export const DEFAULT_CONTROLS_ORIGIN = "https://leaderboard.pickyour.ai";
export const DEFAULT_LOGIN_SUCCESS_PATH = "/account";
export const DEFAULT_PG_POOL_MAX = 12;
export const HARD_PG_POOL_MAX = 16;
export const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
export const FORBIDDEN_DISCORD_BRIDGE_APP_ID = "6066864";
// SHA-256 digest of the Discord bridge Sign-in application identifier (hashed to satisfy secret scanners).
export const FORBIDDEN_BRIDGE_SIGNIN_DIGEST = "018cb080f4c715b23952dd64d9536669b79d187b2c24563d4ee87c36bcdf9344";

const PLACEHOLDER_RE = /REPLACE_FROM_SECRET_MANAGER|REPLACE_WITH_|CHANGE_ME|PENDING_|UNAPPROVED|TODO_/i;
const SYNTHETIC_MARKER_RE = /synthetic[_.:-]|synthetic\.example/i;
const TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const ACTOR_ID_RE = /^[1-9][0-9]{0,19}$/;
const OAUTH_CLIENT_ID_RE = /^[A-Za-z0-9_.-]{4,128}$/;
const APP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const UNSAFE_CTRL_RE = /[\r\n\u0000-\u001f\u007f]/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1"]);
const ALLOWED_ROLES = new Set(["reviewer", "privacy", "operator"]);
const APPROVED_FAMILIES = new Set([
  "issues",
  "pull_requests",
  "comments",
  "commits",
  "releases",
  "timelines",
  "reviews",
  "discussions",
  "project_current",
  "project_history",
  "issue_field_history",
  "content_edits",
  "relationships",
]);

export class HostConfigError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "HostConfigError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new HostConfigError(code, message);
}

function assertNonEmptyToken(value, code, label) {
  if (typeof value !== "string" || !TOKEN_RE.test(value) || PLACEHOLDER_RE.test(value)) {
    fail(code, `${label} must be a valid non-placeholder identifier`);
  }
  return value;
}

function assertSecretString(value, minLength, code, label) {
  if (
    typeof value !== "string" ||
    value.length < minLength ||
    value.length > 4096 ||
    UNSAFE_CTRL_RE.test(value) ||
    PLACEHOLDER_RE.test(value)
  ) {
    fail(code, `${label} is missing, placeholder, or shorter than ${minLength} characters`);
  }
  return value;
}

function parseLoopbackHost(raw, fallback, label) {
  const value = (raw ?? fallback).trim();
  if (!LOOPBACK_HOSTS.has(value)) {
    fail("invalid_bind_host", `${label} must bind loopback only (127.0.0.1 or ::1)`);
  }
  return value;
}

function parsePort(raw, fallback, allowEphemeral, label) {
  if (raw === undefined || raw === "") return fallback;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    fail("invalid_port", `${label} must be a valid TCP port`);
  }
  const port = Number(text);
  const min = allowEphemeral ? 0 : 1;
  if (!Number.isInteger(port) || port < min || port > 65535) {
    fail("invalid_port", `${label} must be between ${min} and 65535`);
  }
  return port;
}

function parsePoolMax(raw) {
  if (raw === undefined || raw === "") return DEFAULT_PG_POOL_MAX;
  const text = String(raw).trim();
  if (!/^[1-9]\d*$/.test(text)) {
    fail("invalid_pg_pool_max", `PG_POOL_MAX must be an integer between 1 and ${HARD_PG_POOL_MAX}`);
  }
  const max = Number(text);
  if (!Number.isInteger(max) || max < 1 || max > HARD_PG_POOL_MAX) {
    fail("invalid_pg_pool_max", `PG_POOL_MAX must not exceed ${HARD_PG_POOL_MAX}`);
  }
  return max;
}

export function assertPrivateDirectoryMode(dirPath, label) {
  if (typeof dirPath !== "string" || !isAbsolute(dirPath)) {
    fail("invalid_state_path", `${label} must be an absolute path`);
  }
  let st;
  try {
    st = lstatSync(dirPath);
  } catch {
    fail("missing_state_directory", `${label} does not exist`);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    fail("invalid_state_directory", `${label} must be a non-symlink directory`);
  }
  if (process.platform !== "win32") {
    const mode = st.mode & 0o777;
    if (mode !== 0o700) {
      fail("insecure_directory_permissions", `${label} must have exact mode 0700 (found ${mode.toString(8)})`);
    }
  }
  return realpathSync(dirPath);
}

export function assertPrivateFileMode(filePath, expectedModes, label, { allowMissing = false } = {}) {
  if (typeof filePath !== "string" || !isAbsolute(filePath)) {
    fail("invalid_private_file_path", `${label} must be an absolute path`);
  }
  const allowedModes = Array.isArray(expectedModes) ? expectedModes : [expectedModes];
  let st;
  try {
    st = lstatSync(filePath);
  } catch (error) {
    if (allowMissing && error && typeof error === "object" && error.code === "ENOENT") {
      return null;
    }
    fail("missing_private_file", `${label} does not exist or is unreadable`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    fail("invalid_private_file", `${label} must be a regular non-symlink file`);
  }
  if (process.platform !== "win32") {
    if (st.nlink !== 1) {
      fail("hardlinked_private_file", `${label} must not be hardlinked`);
    }
    const mode = st.mode & 0o777;
    if (!allowedModes.includes(mode)) {
      const formatted = allowedModes.map((m) => `0${m.toString(8)}`).join(" or ");
      fail("insecure_file_permissions", `${label} must have mode ${formatted} (found 0${mode.toString(8)})`);
    }
  }
  return st;
}

export function assertDisjointPaths(leftDir, rightDir, label) {
  const left = realpathSync(leftDir);
  const right = realpathSync(rightDir);
  const relLR = relative(left, right);
  const relRL = relative(right, left);
  const leftContainsRight = relLR === "" || (!relLR.startsWith(`..${sep}`) && relLR !== ".." && !isAbsolute(relLR));
  const rightContainsLeft = relRL === "" || (!relRL.startsWith(`..${sep}`) && relRL !== ".." && !isAbsolute(relRL));
  if (leftContainsRight || rightContainsLeft) {
    fail("overlapping_state_paths", `${label} directories must be strictly disjoint`);
  }
}

function readAndValidateRsaKeyFile(keyPath) {
  if (typeof keyPath !== "string" || !isAbsolute(keyPath)) {
    fail("invalid_private_file_path", "GITHUB_APP_PRIVATE_KEY_PATH must be an absolute path");
  }
  let fd;
  try {
    fd = openSync(keyPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ELOOP") {
      fail("invalid_private_file", "GITHUB_APP_PRIVATE_KEY_PATH must be a regular non-symlink file");
    }
    fail("missing_private_file", "GITHUB_APP_PRIVATE_KEY_PATH does not exist or is unreadable");
  }
  let pem;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      fail("invalid_private_file", "GITHUB_APP_PRIVATE_KEY_PATH must be a regular non-symlink file");
    }
    if (process.platform !== "win32") {
      if (st.nlink !== 1) {
        fail("hardlinked_private_file", "GITHUB_APP_PRIVATE_KEY_PATH must not be hardlinked");
      }
      const mode = st.mode & 0o777;
      if (mode !== 0o600 && mode !== 0o640) {
        fail(
          "insecure_file_permissions",
          `GITHUB_APP_PRIVATE_KEY_PATH must have mode 0600 or 0640 (found 0${mode.toString(8)})`,
        );
      }
    }
    if (st.size <= 0 || st.size > 65_536) {
      fail("invalid_github_app_private_key", "GITHUB_APP_PRIVATE_KEY_PATH exceeds safe key size limits");
    }
    pem = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }

  let key;
  try {
    key = createPrivateKey(pem);
  } catch {
    fail("invalid_github_app_private_key", "GITHUB_APP_PRIVATE_KEY_PATH does not contain a valid private key");
  }
  if (key.type !== "private" || key.asymmetricKeyType !== "rsa") {
    fail("invalid_github_app_private_key", "GITHUB_APP_PRIVATE_KEY_PATH must contain an RSA private key");
  }
  const bits = key.asymmetricKeyDetails?.modulusLength;
  if (typeof bits !== "number" || bits < 2048) {
    fail("weak_github_app_private_key", "GITHUB_APP_PRIVATE_KEY_PATH RSA modulus must be at least 2048 bits");
  }
  return key;
}

function readConfigJsonFile(configPath) {
  if (typeof configPath !== "string" || !isAbsolute(configPath)) {
    fail("invalid_config_path", "LEADERBOARD_CONFIG_PATH must be an absolute path");
  }
  let fd;
  try {
    fd = openSync(configPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ELOOP") {
      fail("invalid_config_file", "LEADERBOARD_CONFIG_PATH must be a regular non-symlink file");
    }
    fail("missing_config_file", "LEADERBOARD_CONFIG_PATH does not exist or is unreadable");
  }
  let rawText;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      fail("invalid_config_file", "LEADERBOARD_CONFIG_PATH must be a regular non-symlink file");
    }
    if (process.platform !== "win32" && (st.mode & 0o002) !== 0) {
      fail("insecure_config_permissions", "LEADERBOARD_CONFIG_PATH must not be world-writable");
    }
    if (st.size <= 0 || st.size > MAX_CONFIG_BYTES) {
      fail("invalid_config_size", "LEADERBOARD_CONFIG_PATH exceeds size limits");
    }
    rawText = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  try {
    return JSON.parse(rawText);
  } catch {
    fail("invalid_config_json", "LEADERBOARD_CONFIG_PATH is not valid JSON");
  }
}

function assertHttpsOrigin(raw, label) {
  if (typeof raw !== "string") {
    fail("invalid_controls_origin", `${label} must be an HTTPS origin`);
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    fail("invalid_controls_origin", `${label} must be a valid HTTPS origin`);
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.origin !== raw ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash
  ) {
    fail("invalid_controls_origin", `${label} must be an exact HTTPS origin without path, query, or credentials`);
  }
  return raw;
}

/**
 * Validates the non-synthetic production host JSON configuration against metric/contract schemas.
 */
export function parseHostConfig(raw, { contracts, metrics }) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail("invalid_config_schema", "Host configuration must be a JSON object");
  }
  const serialized = JSON.stringify(raw);
  if (raw.isSynthetic === true || SYNTHETIC_MARKER_RE.test(serialized)) {
    fail("synthetic_config_forbidden", "Synthetic markers are forbidden in production host configuration");
  }
  if (raw.schemaVersion !== HOST_CONFIG_SCHEMA_VERSION) {
    fail("invalid_config_schema", `schemaVersion must equal "${HOST_CONFIG_SCHEMA_VERSION}"`);
  }
  if (raw.reviewStatus !== undefined) {
    fail(
      "unreviewed_config_template",
      "Host configuration must not contain reviewStatus template metadata; complete owner review first",
    );
  }

  const version = assertNonEmptyToken(raw.version, "invalid_config_version", "config.version");
  if (raw.organization !== "Pick-Your-AI") {
    fail("invalid_organization", 'config.organization must equal "Pick-Your-AI"');
  }
  const organization = raw.organization;
  const approvalReceipt = assertNonEmptyToken(
    raw.approvalReceipt,
    "missing_approval_receipt",
    "config.approvalReceipt",
  );

  if (!Array.isArray(raw.repositories) || raw.repositories.length === 0 || raw.repositories.length > 100) {
    fail("invalid_repositories", "config.repositories must contain 1..100 approved repositories");
  }
  const seenRepoIds = new Set();
  let primaryInstallationId = null;
  const repositories = raw.repositories.map((entry, idx) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      fail("invalid_repositories", `config.repositories[${idx}] must be an object`);
    }
    const { id, installationId, slug, families, approvalReceipt: repoReceipt } = entry;
    if (!Number.isSafeInteger(id) || id < 1) {
      fail("invalid_repositories", `config.repositories[${idx}].id must be a positive safe integer`);
    }
    if (seenRepoIds.has(id)) {
      fail("duplicate_repository_id", `Duplicate repository id ${id}`);
    }
    seenRepoIds.add(id);

    if (!Number.isSafeInteger(installationId) || installationId < 1) {
      fail("invalid_repositories", `config.repositories[${idx}].installationId must be a positive safe integer`);
    }
    if (primaryInstallationId === null) primaryInstallationId = installationId;
    else if (primaryInstallationId !== installationId) {
      fail(
        "mixed_installation_ids",
        "All repositories in one single-process host config must share one GitHub App installationId",
      );
    }

    if (typeof slug !== "string" || !/^Pick-Your-AI\/[A-Za-z0-9_.-]+$/.test(slug)) {
      fail("invalid_repository_slug", `config.repositories[${idx}].slug must belong to Pick-Your-AI/<repo>`);
    }
    const repoName = slug.slice("Pick-Your-AI/".length);
    if (repoName === "." || repoName === "..") {
      fail("invalid_repository_slug", `config.repositories[${idx}].slug must not use dot path segments`);
    }
    if (!Array.isArray(families) || families.length === 0 || families.length > APPROVED_FAMILIES.size) {
      fail("invalid_repository_families", `config.repositories[${idx}].families must be a non-empty family list`);
    }
    const uniqueFamilies = [...new Set(families)];
    if (
      uniqueFamilies.length !== families.length ||
      uniqueFamilies.some((family) => typeof family !== "string" || !APPROVED_FAMILIES.has(family))
    ) {
      fail("invalid_repository_families", `config.repositories[${idx}].families contains invalid or duplicate family`);
    }
    const checkedReceipt = assertNonEmptyToken(
      repoReceipt,
      "missing_repository_approval_receipt",
      `config.repositories[${idx}].approvalReceipt`,
    );
    return {
      id,
      installationId,
      slug,
      families: uniqueFamilies,
      approvalReceipt: checkedReceipt,
    };
  });

  if (!Array.isArray(raw.policies) || raw.policies.length === 0 || raw.policies.length > 98) {
    fail("invalid_policies", "config.policies must contain 1..98 approved metric policies");
  }
  const knownMetricIds = new Set(metrics.metricRegistryV1.metrics.map((metric) => metric.id));
  const seenMetricIds = new Set();
  const policies = raw.policies.map((entry, idx) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      fail("invalid_policies", `config.policies[${idx}] must be an object`);
    }
    const { policy, signature, approvalReceipt: policyReceipt } = entry;
    if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
      fail("invalid_policies", `config.policies[${idx}].policy must be an object`);
    }
    if (typeof policy.metricId !== "string" || !knownMetricIds.has(policy.metricId)) {
      fail("unknown_metric_policy", `config.policies[${idx}].policy.metricId is not in metricRegistryV1`);
    }
    if (seenMetricIds.has(policy.metricId)) {
      fail("duplicate_metric_policy", `Duplicate metric policy for ${policy.metricId}`);
    }
    seenMetricIds.add(policy.metricId);
    assertNonEmptyToken(policy.version, "invalid_policy_version", `config.policies[${idx}].policy.version`);
    if (policy.definitionVersion !== metrics.metricRegistryV1.policy_version) {
      fail(
        "invalid_policy_definition_version",
        `config.policies[${idx}].policy.definitionVersion must equal ${metrics.metricRegistryV1.policy_version}`,
      );
    }
    try {
      metrics.validateMetricPolicy(policy);
    } catch {
      fail("invalid_metric_policy", `config.policies[${idx}].policy failed validateMetricPolicy`);
    }
    const expectedSignature = metrics.stableJSON(policy);
    if (signature !== expectedSignature) {
      fail("invalid_policy_signature", `config.policies[${idx}].signature does not match canonical policy JSON`);
    }
    const checkedReceipt = assertNonEmptyToken(
      policyReceipt,
      "missing_policy_approval_receipt",
      `config.policies[${idx}].approvalReceipt`,
    );
    return {
      policy: structuredClone(policy),
      signature: expectedSignature,
      approvalReceipt: checkedReceipt,
    };
  });

  if (!Array.isArray(raw.scopes) || raw.scopes.length === 0 || raw.scopes.length > 100) {
    fail("invalid_scopes", "config.scopes must contain 1..100 public scopes");
  }
  const scopes = raw.scopes.map((scope, idx) => {
    let canonicalScope;
    try {
      canonicalScope = publicScopeFromTemplate(scope);
    } catch {
      fail("invalid_scopes", `config.scopes[${idx}] is not a valid public scope`);
    }
    if (canonicalScope.organization !== organization) {
      fail("invalid_scopes", `config.scopes[${idx}].organization must match "${organization}"`);
    }
    return scope.period !== undefined ? { ...canonicalScope, period: scope.period } : canonicalScope;
  });
  try {
    validatePublicationPeriods(scopes);
  } catch {
    fail("invalid_scopes", "config.scopes failed publication period or uniqueness validation");
  }

  let reconciliation;
  if (raw.reconciliation !== undefined) {
    try {
      reconciliation = validateReconciliationPolicy(raw.reconciliation);
    } catch {
      fail("invalid_reconciliation_policy", "config.reconciliation failed policy validation");
    }
  }

  if (!raw.roles || typeof raw.roles !== "object" || Array.isArray(raw.roles)) {
    fail("invalid_role_roster", "config.roles must be an object with version and actors");
  }
  const roleVersion = assertNonEmptyToken(raw.roles.version, "invalid_role_roster", "config.roles.version");
  if (!raw.roles.actors || typeof raw.roles.actors !== "object" || Array.isArray(raw.roles.actors)) {
    fail("invalid_role_roster", "config.roles.actors must map numeric GitHub actor IDs to role lists");
  }
  const roleActors = new Map();
  for (const [actorId, roles] of Object.entries(raw.roles.actors)) {
    if (!ACTOR_ID_RE.test(actorId) || !Array.isArray(roles) || roles.length === 0) {
      fail("invalid_role_roster", `config.roles.actors[${actorId}] must map a numeric actor ID to approved roles`);
    }
    const normalized = [...new Set(roles)].sort();
    if (normalized.some((role) => typeof role !== "string" || !ALLOWED_ROLES.has(role))) {
      fail("invalid_role_roster", `config.roles.actors[${actorId}] contains an unsupported role`);
    }
    roleActors.set(actorId, Object.freeze(normalized));
  }

  const controlsOrigin = assertHttpsOrigin(raw.controlsOrigin ?? DEFAULT_CONTROLS_ORIGIN, "config.controlsOrigin");
  const loginSuccessPath = raw.loginSuccessPath ?? DEFAULT_LOGIN_SUCCESS_PATH;
  if (!["/account", "/controls/session"].includes(loginSuccessPath)) {
    fail("invalid_login_success_path", 'config.loginSuccessPath must be "/account" or "/controls/session"');
  }

  const approvedPolicyVersions =
    raw.approvedPolicyVersions !== undefined
      ? raw.approvedPolicyVersions
      : [...new Set(policies.map((item) => item.policy.version))];
  if (
    !Array.isArray(approvedPolicyVersions) ||
    approvedPolicyVersions.length === 0 ||
    approvedPolicyVersions.some((v) => typeof v !== "string" || !TOKEN_RE.test(v))
  ) {
    fail(
      "invalid_approved_policy_versions",
      "config.approvedPolicyVersions must be a non-empty list of policy versions",
    );
  }

  const collectionRaw = raw.collection ?? {};
  if (typeof collectionRaw !== "object" || Array.isArray(collectionRaw)) {
    fail("invalid_collection_options", "config.collection must be an object");
  }
  const intervalMs = collectionRaw.intervalMs ?? 60_000;
  const maxPages = collectionRaw.maxPages ?? 100;
  if (!Number.isInteger(intervalMs) || intervalMs < 1_000 || intervalMs > 3_600_000) {
    fail("invalid_collection_options", "config.collection.intervalMs must be an integer between 1000 and 3600000");
  }
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 1_000) {
    fail("invalid_collection_options", "config.collection.maxPages must be an integer between 1 and 1000");
  }

  const observabilityRaw = raw.observability ?? {};
  if (!observabilityRaw || typeof observabilityRaw !== "object" || Array.isArray(observabilityRaw)) {
    fail("invalid_observability_options", "config.observability must be an object");
  }
  const freshnessBudgetMs = observabilityRaw.freshnessBudgetMs ?? 300_000;
  const alertCooldownMs = observabilityRaw.alertCooldownMs ?? 300_000;
  const retentionMs = observabilityRaw.retentionMs ?? 86_400_000;
  const maximumEntries = observabilityRaw.maximumEntries ?? 1_000;
  if (!Number.isSafeInteger(freshnessBudgetMs) || freshnessBudgetMs < 1_000 || freshnessBudgetMs > 86_400_000) {
    fail(
      "invalid_observability_options",
      "config.observability.freshnessBudgetMs must be an integer between 1000 and 86400000",
    );
  }
  if (!Number.isSafeInteger(alertCooldownMs) || alertCooldownMs < 1_000 || alertCooldownMs > 86_400_000) {
    fail(
      "invalid_observability_options",
      "config.observability.alertCooldownMs must be an integer between 1000 and 86400000",
    );
  }
  if (!Number.isSafeInteger(retentionMs) || retentionMs < alertCooldownMs || retentionMs > 7 * 86_400_000) {
    fail(
      "invalid_observability_options",
      "config.observability.retentionMs must cover alertCooldownMs and stay within 7 days",
    );
  }
  if (!Number.isSafeInteger(maximumEntries) || maximumEntries < 1 || maximumEntries > 10_000) {
    fail("invalid_observability_options", "config.observability.maximumEntries must be between 1 and 10000");
  }

  const pipelineConfig = {
    version,
    organization,
    approvalReceipt,
    repositories,
    policies,
    scopes,
    ...(reconciliation ? { reconciliation } : {}),
  };
  const configDigest = createHash("sha256").update(metrics.stableJSON(pipelineConfig), "utf8").digest("hex");

  return Object.freeze({
    schemaVersion: HOST_CONFIG_SCHEMA_VERSION,
    pipelineConfig,
    configDigest,
    installationId: primaryInstallationId,
    sourceId: `installation:${primaryInstallationId}`,
    controlsOrigin,
    loginSuccessPath,
    approvedPolicyVersions: Object.freeze([...new Set(approvedPolicyVersions)]),
    roles: Object.freeze({
      version: roleVersion,
      actors: roleActors,
    }),
    collection: Object.freeze({
      intervalMs,
      maxPages,
    }),
    observability: Object.freeze({
      freshnessBudgetMs,
      alertCooldownMs,
      retentionMs,
      maximumEntries,
    }),
  });
}

/**
 * Loads and validates all host environment variables, secrets, private key/directory
 * permissions, PostgreSQL verify-full settings, and non-synthetic JSON configuration.
 */
export function loadHostRuntimeSettings({
  env = process.env,
  components,
  skipDatabaseValidation = false,
  allowEphemeralPorts = false,
}) {
  if (!components?.contracts || !components?.metrics) {
    fail("missing_components", "Loaded pipeline components are required");
  }

  const configPath = env.LEADERBOARD_CONFIG_PATH;
  const rawConfig = readConfigJsonFile(configPath);
  const hostConfig = parseHostConfig(rawConfig, components);

  // Database validation (skipped only when an injected test adapter like PGlite is supplied)
  const database = skipDatabaseValidation ? null : validateProductionDatabaseUrl(env.DATABASE_URL, env);
  const pgPoolMax = parsePoolMax(env.PG_POOL_MAX);

  // Private filesystem state & strict 0700/0600 permissions + disjointness
  const controlsDbPath = env.LEADERBOARD_CONTROLS_DB_PATH || "/var/lib/leaderboard/controls/controls.sqlite";
  if (!isAbsolute(controlsDbPath)) {
    fail("invalid_state_path", "LEADERBOARD_CONTROLS_DB_PATH must be an absolute path");
  }
  const controlsDir = assertPrivateDirectoryMode(dirname(controlsDbPath), "controls directory");
  assertPrivateFileMode(controlsDbPath, 0o600, "LEADERBOARD_CONTROLS_DB_PATH", { allowMissing: true });
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    assertPrivateFileMode(`${controlsDbPath}${suffix}`, 0o600, `LEADERBOARD_CONTROLS_DB_PATH${suffix}`, {
      allowMissing: true,
    });
  }
  const checkpointsDir = assertPrivateDirectoryMode(
    env.LEADERBOARD_CHECKPOINTS_DIR || "/var/lib/leaderboard/checkpoints",
    "LEADERBOARD_CHECKPOINTS_DIR",
  );
  const checkpointAuthorityDir = assertPrivateDirectoryMode(
    env.LEADERBOARD_CHECKPOINT_AUTHORITY_DIR || "/var/lib/leaderboard/checkpoint-authority",
    "LEADERBOARD_CHECKPOINT_AUTHORITY_DIR",
  );
  assertDisjointPaths(checkpointsDir, checkpointAuthorityDir, "checkpoints and checkpoint-authority");
  assertDisjointPaths(controlsDir, checkpointsDir, "controls and checkpoints");
  assertDisjointPaths(controlsDir, checkpointAuthorityDir, "controls and checkpoint-authority");

  // Loopback-only listener bindings
  const listeners = Object.freeze({
    public: Object.freeze({
      host: parseLoopbackHost(env.LEADERBOARD_PUBLIC_HOST, "127.0.0.1", "LEADERBOARD_PUBLIC_HOST"),
      port: parsePort(env.LEADERBOARD_PUBLIC_PORT, 3001, allowEphemeralPorts, "LEADERBOARD_PUBLIC_PORT"),
    }),
    controls: Object.freeze({
      host: parseLoopbackHost(env.LEADERBOARD_CONTROLS_HOST, "127.0.0.1", "LEADERBOARD_CONTROLS_HOST"),
      port: parsePort(env.LEADERBOARD_CONTROLS_PORT, 3002, allowEphemeralPorts, "LEADERBOARD_CONTROLS_PORT"),
    }),
    webhook: Object.freeze({
      host: parseLoopbackHost(env.LEADERBOARD_WEBHOOK_HOST, "127.0.0.1", "LEADERBOARD_WEBHOOK_HOST"),
      port: parsePort(env.LEADERBOARD_WEBHOOK_PORT, 3003, allowEphemeralPorts, "LEADERBOARD_WEBHOOK_PORT"),
    }),
    diagnostics: Object.freeze({
      host: parseLoopbackHost(env.LEADERBOARD_DIAGNOSTICS_HOST, "127.0.0.1", "LEADERBOARD_DIAGNOSTICS_HOST"),
      port: parsePort(
        env.LEADERBOARD_DIAGNOSTICS_PORT,
        allowEphemeralPorts ? 0 : 3004,
        allowEphemeralPorts,
        "LEADERBOARD_DIAGNOSTICS_PORT",
      ),
    }),
  });
  const seenEndpoints = new Set();
  for (const listener of [listeners.public, listeners.controls, listeners.webhook, listeners.diagnostics]) {
    if (listener.port === 0 && allowEphemeralPorts) continue;
    const key = `${listener.host}:${listener.port}`;
    if (seenEndpoints.has(key)) {
      fail(
        "duplicate_listener_endpoint",
        "public, controls, webhook, and diagnostics listeners must bind distinct loopback ports",
      );
    }
    seenEndpoints.add(key);
  }

  const environment = (env.LEADERBOARD_ENVIRONMENT || "production").trim();
  if (!/^[a-z0-9_-]{1,32}$/.test(environment)) {
    fail("invalid_environment", "LEADERBOARD_ENVIRONMENT must match [a-z0-9_-]{1,32}");
  }

  // Optional approved HTTP alert webhook destination (validated strictly to HTTPS when present)
  let alertWebhookUrl = null;
  let alertWebhookToken = null;
  const hasAlertUrl = Boolean(env.LEADERBOARD_ALERT_WEBHOOK_URL && env.LEADERBOARD_ALERT_WEBHOOK_URL.trim() !== "");
  const hasAlertToken = Boolean(
    env.LEADERBOARD_ALERT_WEBHOOK_TOKEN && env.LEADERBOARD_ALERT_WEBHOOK_TOKEN.trim() !== "",
  );
  if (hasAlertToken && !hasAlertUrl) {
    fail(
      "orphan_alert_token",
      "LEADERBOARD_ALERT_WEBHOOK_TOKEN cannot be configured without LEADERBOARD_ALERT_WEBHOOK_URL",
    );
  }
  if (hasAlertUrl) {
    try {
      alertWebhookUrl = validateAlertEndpointUrl(env.LEADERBOARD_ALERT_WEBHOOK_URL.trim());
    } catch {
      fail("invalid_alert_endpoint", "LEADERBOARD_ALERT_WEBHOOK_URL must be a valid non-placeholder HTTPS URL");
    }
    if (hasAlertToken) {
      alertWebhookToken = assertSecretString(
        env.LEADERBOARD_ALERT_WEBHOOK_TOKEN,
        16,
        "invalid_alert_token",
        "LEADERBOARD_ALERT_WEBHOOK_TOKEN",
      );
    }
  }

  // Cryptographic secrets & GitHub App/OAuth credentials (strict fail-closed)
  const cursorSecret = assertSecretString(
    env.LEADERBOARD_CURSOR_SECRET,
    32,
    "invalid_cursor_secret",
    "LEADERBOARD_CURSOR_SECRET",
  );
  const primaryWebhookSecret = assertSecretString(
    env.GITHUB_WEBHOOK_SECRET,
    32,
    "invalid_webhook_secret",
    "GITHUB_WEBHOOK_SECRET",
  );
  const webhookSecrets = [primaryWebhookSecret];
  if (env.GITHUB_WEBHOOK_SECRET_PREVIOUS && env.GITHUB_WEBHOOK_SECRET_PREVIOUS.trim() !== "") {
    const previousWebhookSecret = assertSecretString(
      env.GITHUB_WEBHOOK_SECRET_PREVIOUS,
      32,
      "invalid_webhook_secret",
      "GITHUB_WEBHOOK_SECRET_PREVIOUS",
    );
    if (previousWebhookSecret === primaryWebhookSecret) {
      fail("duplicate_webhook_secret", "GITHUB_WEBHOOK_SECRET_PREVIOUS must differ from GITHUB_WEBHOOK_SECRET");
    }
    webhookSecrets.push(previousWebhookSecret);
  }

  const githubAppId = env.GITHUB_APP_ID;
  if (typeof githubAppId !== "string" || !APP_ID_RE.test(githubAppId) || PLACEHOLDER_RE.test(githubAppId)) {
    fail("invalid_github_app_id", "GITHUB_APP_ID is missing or invalid");
  }
  if (githubAppId.trim() === FORBIDDEN_DISCORD_BRIDGE_APP_ID) {
    fail(
      "forbidden_reused_bridge_app",
      "Refusing Discord bridge GitHub App ID 6066864; register a dedicated read-only leaderboard collector App",
    );
  }
  const githubAppPrivateKey = readAndValidateRsaKeyFile(env.GITHUB_APP_PRIVATE_KEY_PATH);

  const oauthClientId = env.GITHUB_OAUTH_CLIENT_ID;
  if (
    typeof oauthClientId !== "string" ||
    !OAUTH_CLIENT_ID_RE.test(oauthClientId) ||
    PLACEHOLDER_RE.test(oauthClientId)
  ) {
    fail("invalid_oauth_client_id", "GITHUB_OAUTH_CLIENT_ID is missing or invalid");
  }
  if (createHash("sha256").update(oauthClientId.trim(), "utf8").digest("hex") === FORBIDDEN_BRIDGE_SIGNIN_DIGEST) {
    fail(
      "forbidden_reused_bridge_oauth",
      "Refusing Discord bridge OAuth Client ID; register a dedicated leaderboard Sign-In OAuth App",
    );
  }
  const oauthClientSecret = assertSecretString(
    env.GITHUB_OAUTH_CLIENT_SECRET,
    16,
    "invalid_oauth_client_secret",
    "GITHUB_OAUTH_CLIENT_SECRET",
  );

  return Object.freeze({
    environment,
    hostConfig,
    database,
    pgPoolMax,
    paths: Object.freeze({
      controlsDir,
      controlsDbPath: resolve(controlsDir, relative(dirname(controlsDbPath), controlsDbPath)),
      checkpointsDir,
      checkpointAuthorityDir,
    }),
    listeners,
    secrets: Object.freeze({
      cursorSecret,
      webhookSecrets: Object.freeze(webhookSecrets),
      githubAppId,
      githubAppPrivateKey,
      oauthClientId,
      oauthClientSecret,
      alertWebhookUrl,
      alertWebhookToken,
    }),
  });
}
