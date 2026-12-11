#!/usr/bin/env node
/**
 * Read-only Pick-Your-AI GitHub source inventory generator and validator (issues #41, #53).
 *
 * Queries the organization read-only over strict https://api.github.com to capture:
 *   - Immutable numeric repository database IDs, visibility ("public" only), and default branches
 *   - Public Organization Project v2 immutable IDs (PVT_...), numbers, titles, and field schemas
 *
 * Emits a reviewable, non-secret candidate template aligned with infra/host/host-config.mjs
 * (`leaderboard-host-config/v1`) with placeholder owner approval receipts so the production
 * host remains fail-closed until an owner explicitly reviews and signs off.
 */
import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createGithubAppTokenProvider, nextRestLink } from "../packages/github/dist/index.js";
import { metricRegistryV1, stableJSON } from "../packages/metrics/dist/index.js";
import { assertPrivateFileMode } from "../infra/host/host-config.mjs";

export const INVENTORY_SCHEMA_VERSION = "leaderboard-host-config/v1";
export const FORBIDDEN_DISCORD_BRIDGE_APP_ID = "6066864";
// SHA-256 digest of the Discord bridge Sign-in application identifier (hashed to satisfy secret scanners).
export const FORBIDDEN_BRIDGE_SIGNIN_DIGEST = "018cb080f4c715b23952dd64d9536669b79d187b2c24563d4ee87c36bcdf9344";

const GITHUB_API_ORIGIN = "https://api.github.com";
const DEFAULT_API_VERSION = "2022-11-28";
const DEFAULT_ORGANIZATION = "Pick-Your-AI";
const MAX_REST_PAGES = 20;
const MAX_GRAPHQL_PAGES = 20;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const DEFAULT_FAMILIES = Object.freeze(["issues", "pull_requests"]);
const SECRET_LEAK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/;

const ORG_PROJECTS_QUERY = `
query($login: String!, $first: Int!, $after: String) {
  organization(login: $login) {
    projectsV2(first: $first, after: $after) {
      nodes {
        id
        number
        title
        public
        closed
        url
        fields(first: 50) {
          nodes {
            ... on ProjectV2FieldCommon {
              id
              name
              dataType
            }
          }
        }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
}
`;

export class InventoryError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "InventoryError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new InventoryError(code, message);
}

export function assertNoDiscordBridgeReuse(env = process.env) {
  if (String(env.GITHUB_APP_ID ?? "").trim() === FORBIDDEN_DISCORD_BRIDGE_APP_ID) {
    fail(
      "forbidden_reused_bridge_app",
      "Refusing Discord bridge GitHub App ID 6066864; register a dedicated read-only leaderboard collector App.",
    );
  }
  const oauthClientId = String(env.GITHUB_OAUTH_CLIENT_ID ?? "").trim();
  if (
    oauthClientId &&
    createHash("sha256").update(oauthClientId, "utf8").digest("hex") === FORBIDDEN_BRIDGE_SIGNIN_DIGEST
  ) {
    fail(
      "forbidden_reused_bridge_oauth",
      "Refusing Discord bridge OAuth Client ID; register a dedicated leaderboard Sign-In OAuth App.",
    );
  }
}

export function assertNoSecretLeak(value, secretValues = []) {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  if (SECRET_LEAK_RE.test(serialized)) {
    fail("secret_leak_detected", "Refusing to emit output containing credential material");
  }
  for (const secret of secretValues) {
    if (typeof secret === "string" && secret.length >= 8 && serialized.includes(secret)) {
      fail("secret_leak_detected", "Refusing to emit output containing active runtime credentials");
    }
  }
}

function assertTrustedGithubUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl, GITHUB_API_ORIGIN);
  } catch {
    fail("unsafe_api_url", "Invalid GitHub API URL");
  }
  if (parsed.protocol !== "https:" || parsed.origin !== GITHUB_API_ORIGIN || parsed.username || parsed.password) {
    fail("unsafe_api_url", "Refusing request outside https://api.github.com");
  }
  return parsed.href;
}

export async function writeOutputNoFollow(filePath, content, mode = 0o640) {
  let handle;
  try {
    handle = await open(
      filePath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW,
      mode,
    );
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ELOOP") {
      fail("unsafe_output_path", "Refusing to write output through a symbolic link");
    }
    fail("output_write_failed", "Failed to open output path safely");
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      fail("unsafe_output_path", "Output path must be a regular file");
    }
    await handle.writeFile(content, "utf8");
    if (process.platform !== "win32") {
      await handle.chmod(mode);
    }
  } finally {
    await handle.close();
  }
}

function readRegularFileNoFollow(filePath, maxBytes, label) {
  let fd;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ELOOP") {
      fail("invalid_file", `${label} must be a regular non-symlink file`);
    }
    fail("invalid_file", `${label} does not exist or is unreadable`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) {
      fail("invalid_file", `${label} must be a regular file within size limits`);
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

async function readBoundedJson(response, maxBytes = MAX_RESPONSE_BYTES) {
  if (!response.body) return {};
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
        fail("response_too_large", "GitHub API response exceeded byte limit");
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
    try {
      return text.trim() ? JSON.parse(text) : {};
    } catch {
      fail("invalid_json_response", "GitHub API returned malformed JSON");
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function githubJsonRequest(
  url,
  { method = "GET", token, body, fetchImpl = globalThis.fetch, timeoutMs = 15_000, maxBytes = MAX_RESPONSE_BYTES },
) {
  const safeUrl = assertTrustedGithubUrl(url);
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": DEFAULT_API_VERSION,
    "User-Agent": "pick-your-ai-leaderboard-inventory",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(body ? { "Content-Type": "application/json" } : {}),
  };
  let response;
  try {
    response = await fetchImpl(safeUrl, {
      method,
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    fail("github_transport_error", "GitHub API request failed");
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    fail("github_api_error", `GitHub API returned HTTP ${response.status}`);
  }
  const data = await readBoundedJson(response, maxBytes);
  return { data, link: response.headers.get("link") };
}

async function fetchOrganizationRepositories({ organization, token, fetchImpl }) {
  const items = [];
  const visited = new Set();
  let nextUrl = `${GITHUB_API_ORIGIN}/orgs/${encodeURIComponent(organization)}/repos?type=public&per_page=100`;

  for (let page = 0; page < MAX_REST_PAGES && nextUrl; page += 1) {
    const trusted = assertTrustedGithubUrl(nextUrl);
    if (visited.has(trusted)) fail("pagination_cycle", "Repeated repository pagination URL");
    visited.add(trusted);

    const { data, link } = await githubJsonRequest(trusted, { token, fetchImpl });
    if (!Array.isArray(data)) fail("invalid_repo_response", "Expected array of repositories from GitHub");
    items.push(...data);
    nextUrl = nextRestLink(link) ?? null;
  }
  if (nextUrl) {
    fail("pagination_limit_exceeded", "Repository listing exceeded pagination safety limit");
  }
  return items;
}

async function fetchOrganizationProjects({ organization, token, fetchImpl }) {
  const nodes = [];
  const seenCursors = new Set();
  let after = null;
  let finished = false;

  for (let page = 0; page < MAX_GRAPHQL_PAGES; page += 1) {
    const { data } = await githubJsonRequest(`${GITHUB_API_ORIGIN}/graphql`, {
      method: "POST",
      token,
      body: {
        query: ORG_PROJECTS_QUERY,
        variables: { login: organization, first: 100, after },
      },
      fetchImpl,
    });
    if (!data || typeof data !== "object" || (Array.isArray(data.errors) && data.errors.length > 0)) {
      fail("graphql_projects_error", "Failed to read organization Projects v2 via GraphQL");
    }
    const connection = data.data?.organization?.projectsV2;
    if (!connection || !Array.isArray(connection.nodes)) {
      fail("invalid_projects_response", "Unexpected GraphQL Projects v2 response shape");
    }
    for (const node of connection.nodes) {
      if (node && typeof node === "object") nodes.push(node);
    }
    if (!connection.pageInfo?.hasNextPage) {
      finished = true;
      break;
    }
    const endCursor = connection.pageInfo.endCursor;
    if (typeof endCursor !== "string" || !endCursor || seenCursors.has(endCursor)) {
      fail("pagination_cycle", "Invalid or repeated GraphQL endCursor");
    }
    seenCursors.add(endCursor);
    after = endCursor;
  }
  if (!finished) {
    fail("pagination_limit_exceeded", "Projects v2 listing exceeded pagination safety limit");
  }
  return nodes;
}

function isStrictlyPublicRepo(repo) {
  if (!repo || typeof repo !== "object") return false;
  if (repo.private !== false) return false;
  if (repo.visibility !== "public") return false;
  return true;
}

function buildBaselinePolicies() {
  const issuesDef = metricRegistryV1.metrics.find((m) => m.id === "issues_opened");
  const policy = {
    metricId: "issues_opened",
    version: "policy-v1",
    definitionVersion: metricRegistryV1.policy_version,
    unit: issuesDef.definition.unit,
    aggregation: "count",
    dateBasis: "occurredAt",
    rankedStates: ["observed"],
    roles: ["reporter"],
    groupBy: "actor_artifact",
    sources: ["github_rest"],
    minimumSamples: 1,
    rank: true,
  };
  return [
    {
      policy,
      signature: stableJSON(policy),
      approvalReceipt: "PENDING_OWNER_APPROVAL_RECEIPT",
    },
  ];
}

/**
 * Validates a generated or hand-edited source inventory / host config candidate document.
 * Strictly rejects any private/non-public repository, private Project v2, wrong org, or secret leak.
 */
export function validateSourceInventory(document, { expectedOrganization = DEFAULT_ORGANIZATION } = {}) {
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    fail("invalid_inventory", "Inventory document must be a JSON object");
  }
  assertNoSecretLeak(document);

  if (document.schemaVersion !== INVENTORY_SCHEMA_VERSION) {
    fail("invalid_schema_version", `schemaVersion must equal "${INVENTORY_SCHEMA_VERSION}"`);
  }
  if (document.organization !== expectedOrganization) {
    fail("organization_mismatch", `organization must equal "${expectedOrganization}"`);
  }
  if (!Array.isArray(document.repositories) || document.repositories.length === 0) {
    fail("empty_repositories", "Inventory must contain at least one public repository");
  }

  const seenRepoIds = new Set();
  for (const [idx, repo] of document.repositories.entries()) {
    if (!repo || typeof repo !== "object" || Array.isArray(repo)) {
      fail("invalid_repository", `repositories[${idx}] must be an object`);
    }
    if (repo.private === true || repo.visibility !== "public") {
      fail(
        "private_repository_rejected",
        `repositories[${idx}] (${String(repo.slug ?? "unknown")}) is not explicitly public`,
      );
    }
    if (!Number.isSafeInteger(repo.id) || repo.id < 1) {
      fail("invalid_repository", `repositories[${idx}].id must be a positive safe integer`);
    }
    if (seenRepoIds.has(repo.id)) {
      fail("duplicate_repository_id", `Duplicate repository ID ${repo.id}`);
    }
    seenRepoIds.add(repo.id);

    const slugPrefix = `${expectedOrganization.toLowerCase()}/`;
    if (
      typeof repo.slug !== "string" ||
      !repo.slug.toLowerCase().startsWith(slugPrefix) ||
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo.slug)
    ) {
      fail("organization_mismatch", `repositories[${idx}].slug must belong to ${expectedOrganization}`);
    }
    const repoSegment = repo.slug.split("/")[1];
    if (repoSegment === "." || repoSegment === "..") {
      fail("invalid_repository", `repositories[${idx}].slug must not use dot segments`);
    }
    if (typeof repo.defaultBranch !== "string" || !repo.defaultBranch.trim()) {
      fail("invalid_repository", `repositories[${idx}].defaultBranch is required`);
    }
    if (!Array.isArray(repo.families) || repo.families.length === 0) {
      fail("invalid_repository", `repositories[${idx}].families must be a non-empty array`);
    }
  }

  const projects = document.inventory?.projects ?? [];
  if (!Array.isArray(projects)) {
    fail("invalid_projects", "inventory.projects must be an array");
  }
  const seenProjectIds = new Set();
  for (const [idx, project] of projects.entries()) {
    if (!project || typeof project !== "object" || Array.isArray(project)) {
      fail("invalid_projects", `inventory.projects[${idx}] must be an object`);
    }
    if (project.public !== true) {
      fail("private_project_rejected", `inventory.projects[${idx}] must be explicitly public`);
    }
    if (typeof project.id !== "string" || !/^PVT_[A-Za-z0-9_-]{5,200}$/.test(project.id)) {
      fail("invalid_projects", `inventory.projects[${idx}].id must be a valid GitHub Project v2 ID`);
    }
    if (seenProjectIds.has(project.id)) {
      fail("duplicate_project_id", `Duplicate Project v2 ID ${project.id}`);
    }
    seenProjectIds.add(project.id);
    if (!Number.isSafeInteger(project.number) || project.number < 1) {
      fail("invalid_projects", `inventory.projects[${idx}].number must be a positive integer`);
    }
  }

  return {
    valid: true,
    organization: document.organization,
    repositoryCount: document.repositories.length,
    projectCount: projects.length,
  };
}

/**
 * Generates a reviewable non-secret config template for infra/host/config.production.json
 * by querying Pick-Your-AI repositories (REST) and Projects v2 (GraphQL) strictly read-only.
 */
export async function buildSourceInventory({
  organization = DEFAULT_ORGANIZATION,
  installationId = null,
  allowRepos = null,
  allowProjects = null,
  includeArchived = false,
  skipProjects = false,
  token = undefined,
  fetchImpl = globalThis.fetch,
  now = Date.now,
} = {}) {
  if (typeof organization !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(organization)) {
    fail("invalid_organization", "Invalid GitHub organization login");
  }
  if (installationId !== null && (!Number.isSafeInteger(installationId) || installationId < 1)) {
    fail("invalid_installation_id", "installationId must be null or a positive safe integer");
  }

  const rawRepos = await fetchOrganizationRepositories({ organization, token, fetchImpl });
  const bySlugLower = new Map();
  for (const repo of rawRepos) {
    if (typeof repo?.full_name === "string") {
      bySlugLower.set(repo.full_name.toLowerCase(), repo);
    }
  }

  let selectedRepos;
  if (Array.isArray(allowRepos) && allowRepos.length > 0) {
    selectedRepos = [];
    const seen = new Set();
    for (const requestedSlug of allowRepos) {
      const normalized = String(requestedSlug).trim().toLowerCase();
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      if (!normalized.startsWith(`${organization.toLowerCase()}/`)) {
        fail("organization_mismatch", `Allowlisted repository ${requestedSlug} is outside ${organization}`);
      }
      const match = bySlugLower.get(normalized);
      if (!match) {
        fail("repository_not_found", `Allowlisted repository ${requestedSlug} was not found in ${organization}`);
      }
      if (!isStrictlyPublicRepo(match)) {
        fail("private_repository_rejected", `Allowlisted repository ${match.full_name} is private or non-public`);
      }
      selectedRepos.push(match);
    }
  } else {
    selectedRepos = rawRepos.filter((repo) => {
      if (!isStrictlyPublicRepo(repo)) return false;
      if (!includeArchived && repo.archived === true) return false;
      return true;
    });
  }

  const repositories = selectedRepos
    .map((repo) => {
      if (!Number.isSafeInteger(repo.id) || repo.id < 1) {
        fail("invalid_repo_response", "Repository missing positive numeric database ID");
      }
      if (typeof repo.default_branch !== "string" || !repo.default_branch.trim()) {
        fail("invalid_repo_response", `Repository ${repo.full_name} missing default_branch`);
      }
      return {
        id: repo.id,
        installationId,
        slug: repo.full_name,
        visibility: "public",
        defaultBranch: repo.default_branch,
        archived: repo.archived === true,
        families: [...DEFAULT_FAMILIES],
        approvalReceipt: "PENDING_OWNER_APPROVAL_RECEIPT",
      };
    })
    .sort((a, b) => a.id - b.id);

  let projects = [];
  if (!skipProjects && Array.isArray(allowProjects) && allowProjects.length > 0 && !token) {
    fail("token_required_for_projects", "Authentication token is required when allowProjects is specified");
  }
  if (!skipProjects && token) {
    const rawProjects = await fetchOrganizationProjects({ organization, token, fetchImpl });
    const allowProjectSet =
      Array.isArray(allowProjects) && allowProjects.length > 0 ? new Set(allowProjects.map(String)) : null;

    if (allowProjectSet) {
      for (const requestedId of allowProjectSet) {
        const found = rawProjects.find((p) => p.id === requestedId || String(p.number) === requestedId);
        if (!found) fail("project_not_found", `Allowlisted Project ${requestedId} not found in ${organization}`);
        if (found.public !== true) {
          fail("private_project_rejected", `Allowlisted Project ${found.id} is private`);
        }
      }
    }

    projects = rawProjects
      .filter((project) => {
        if (project.public !== true) return false;
        if (allowProjectSet && !allowProjectSet.has(project.id) && !allowProjectSet.has(String(project.number))) {
          return false;
        }
        return true;
      })
      .map((project) => ({
        id: project.id,
        number: project.number,
        title: String(project.title ?? ""),
        public: true,
        closed: project.closed === true,
        fields: (Array.isArray(project.fields?.nodes) ? project.fields.nodes : [])
          .filter((field) => field && typeof field.id === "string" && typeof field.name === "string")
          .map((field) => ({
            id: field.id,
            name: field.name,
            dataType: String(field.dataType ?? "UNKNOWN"),
          }))
          .sort((a, b) => a.id.localeCompare(b.id)),
      }))
      .sort((a, b) => a.number - b.number);
  }

  const generatedAt = new Date(now()).toISOString();
  const dateStamp = generatedAt.slice(0, 10);

  const document = {
    schemaVersion: INVENTORY_SCHEMA_VERSION,
    reviewStatus: "PENDING_OWNER_REVIEW",
    version: `production-candidate-${dateStamp}`,
    organization,
    approvalReceipt: "PENDING_OWNER_APPROVAL_RECEIPT",
    repositories,
    policies: buildBaselinePolicies(),
    scopes: [
      {
        organization,
        repository: null,
        workstream: null,
        start: null,
        end: null,
        period: "all",
      },
    ],
    roles: {
      version: "PENDING_ROLE_ROSTER_VERSION",
      actors: {},
    },
    controlsOrigin: "https://leaderboard.pickyour.ai",
    loginSuccessPath: "/account",
    collection: {
      intervalMs: 60_000,
      maxPages: 100,
    },
    inventory: {
      generatedAt,
      sourceOrigin: GITHUB_API_ORIGIN,
      projects,
    },
  };

  validateSourceInventory(document, { expectedOrganization: organization });
  assertNoSecretLeak(document, token ? [token] : []);
  return document;
}

export function parseInventoryCliArgs(argv) {
  const args = {
    validatePath: null,
    organization: DEFAULT_ORGANIZATION,
    installationId: null,
    allowRepos: null,
    allowProjects: null,
    includeArchived: false,
    skipProjects: false,
    outputPath: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--include-archived") {
      args.includeArchived = true;
    } else if (flag === "--skip-projects") {
      args.skipProjects = true;
    } else if (
      ["--validate", "--organization", "--installation-id", "--allow-repos", "--allow-projects", "--output"].includes(
        flag,
      )
    ) {
      const value = argv[++i];
      if (!value || value.startsWith("--")) fail("invalid_cli_args", `Missing value for ${flag}`);
      if (flag === "--validate") args.validatePath = value;
      else if (flag === "--organization") args.organization = value;
      else if (flag === "--installation-id") {
        if (!/^[1-9]\d*$/.test(value)) fail("invalid_installation_id", "Invalid --installation-id");
        args.installationId = Number(value);
      } else if (flag === "--allow-repos") {
        args.allowRepos = value
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
      } else if (flag === "--allow-projects") {
        args.allowProjects = value
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
      } else if (flag === "--output") {
        args.outputPath = value;
      }
    } else {
      fail("invalid_cli_args", `Unknown flag: ${flag}`);
    }
  }
  return args;
}

async function resolveCliToken(args, env = process.env) {
  assertNoDiscordBridgeReuse(env);
  if (env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY_PATH) {
    if (!args.installationId) {
      fail("missing_installation_id", "--installation-id is required when authenticating with a GitHub App");
    }
    assertPrivateFileMode(env.GITHUB_APP_PRIVATE_KEY_PATH, [0o600, 0o640], "GITHUB_APP_PRIVATE_KEY_PATH");
    const pem = readRegularFileNoFollow(env.GITHUB_APP_PRIVATE_KEY_PATH, 65_536, "GITHUB_APP_PRIVATE_KEY_PATH");
    const provider = createGithubAppTokenProvider({
      appId: env.GITHUB_APP_ID,
      privateKey: pem,
      installationIds: [args.installationId],
    });
    try {
      return await provider.token(`installation:${args.installationId}`);
    } finally {
      provider.invalidateAll();
    }
  }
  return env.GITHUB_TOKEN?.trim() || undefined;
}

async function main(argv = process.argv.slice(2)) {
  const args = parseInventoryCliArgs(argv);
  if (args.validatePath) {
    const raw = readRegularFileNoFollow(args.validatePath, 2 * 1024 * 1024, "Inventory file");
    const parsed = JSON.parse(raw);
    const summary = validateSourceInventory(parsed, { expectedOrganization: args.organization });
    console.info(JSON.stringify(summary));
    return;
  }

  const token = await resolveCliToken(args, process.env);
  const document = await buildSourceInventory({
    organization: args.organization,
    installationId: args.installationId,
    allowRepos: args.allowRepos,
    allowProjects: args.allowProjects,
    includeArchived: args.includeArchived,
    skipProjects: args.skipProjects,
    token,
  });

  const serialized = `${JSON.stringify(document, null, 2)}\n`;
  assertNoSecretLeak(serialized, token ? [token] : []);
  if (args.outputPath) {
    await writeOutputNoFollow(args.outputPath, serialized, 0o640);
    console.info(`Wrote sanitized inventory template to ${args.outputPath}`);
  } else {
    process.stdout.write(serialized);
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
    const safeCode = error instanceof InventoryError ? error.code : "inventory_failed";
    console.error(`build-source-inventory: ${safeCode}`);
    process.exitCode = 1;
  });
}
