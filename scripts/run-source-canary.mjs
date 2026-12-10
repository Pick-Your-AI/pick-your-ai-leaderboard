#!/usr/bin/env node
/**
 * Executable capability canary wrapper around apps/pipeline/src/github-source-canary.mjs (issues #45, #50).
 *
 * Authenticates via the newly installed read-only Collection GitHub App (RS256 JWT + short-lived
 * installation token), executes the protected-host REST canary (repository, issue events, PR reviews,
 * checkpoint scan + reuse parity), verifies read-only GraphQL access, validates zero write/admin
 * permissions from GitHub's authoritative token grant response, and emits a sanitized capability receipt.
 */
import { randomUUID } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runGithubSourceCanary } from "../apps/pipeline/src/github-source-canary.mjs";
import {
  FileCheckpointStore,
  GithubAppAuthError,
  GithubClientError,
  GithubReadClient,
  createGithubAppTokenProvider,
} from "../packages/github/dist/index.js";
import { assertDisjointPaths, assertPrivateDirectoryMode, assertPrivateFileMode } from "../infra/host/host-config.mjs";
import {
  FORBIDDEN_DISCORD_BRIDGE_APP_ID,
  assertNoDiscordBridgeReuse,
  assertNoSecretLeak,
  writeOutputNoFollow,
} from "./build-source-inventory.mjs";

export const CANARY_RECEIPT_SCHEMA_VERSION = "github-source-canary-receipt/v1";

const GITHUB_API_ORIGIN = "https://api.github.com";
const DEFAULT_API_VERSION = "2022-11-28";
const DEFAULT_ORGANIZATION = "Pick-Your-AI";

const REQUIRED_READ_PERMISSIONS = Object.freeze(["metadata", "contents", "issues", "pull_requests"]);
const FORBIDDEN_PERMISSIONS = new Set([
  "administration",
  "members",
  "secrets",
  "security_events",
  "organization_administration",
  "organization_secrets",
  "organization_hooks",
  "organization_user_blocking",
  "vulnerability_alerts",
  "dependabot_secrets",
  "codespaces_secrets",
  "actions_secrets",
  "environments",
]);

const GRAPHQL_REPO_ONLY_PROBE = `
query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    databaseId
    isPrivate
    defaultBranchRef {
      name
    }
    issues(first: 1) {
      totalCount
    }
    pullRequests(first: 1) {
      totalCount
    }
  }
}
`;

const GRAPHQL_REPO_AND_PROJECTS_PROBE = `
query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    databaseId
    isPrivate
    defaultBranchRef {
      name
    }
    issues(first: 1) {
      totalCount
    }
    pullRequests(first: 1) {
      totalCount
    }
  }
  organization(login: $owner) {
    projectsV2(first: 1) {
      totalCount
    }
  }
}
`;

export class SourceCanaryWrapperError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "SourceCanaryWrapperError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new SourceCanaryWrapperError(code, message);
}

/**
 * Verifies GitHub's authoritative token-exchange grant metadata strictly enforces
 * read-only least privilege with zero write/admin or excluded permissions.
 */
export function verifyReadOnlyPermissions(grant) {
  if (!grant || typeof grant !== "object" || !grant.permissions || typeof grant.permissions !== "object") {
    fail("permission_metadata_unavailable", "Installation token response did not include permission metadata");
  }
  const entries = Object.entries(grant.permissions);
  if (entries.length === 0) {
    fail("permission_metadata_unavailable", "Installation token permissions object is empty");
  }

  for (const [permission, level] of entries) {
    if (level !== "read") {
      fail(
        "write_permission_detected",
        `Refusing non-read permission "${permission}:${String(level)}" on read-only collector App`,
      );
    }
    if (FORBIDDEN_PERMISSIONS.has(permission)) {
      fail(
        "forbidden_permission_detected",
        `Refusing explicitly excluded permission "${permission}" on read-only collector App`,
      );
    }
  }

  const missingRequired = REQUIRED_READ_PERMISSIONS.filter((perm) => grant.permissions[perm] !== "read");
  if (missingRequired.length > 0) {
    fail(
      "missing_required_read_permission",
      `Collection App is missing required read permissions: ${missingRequired.join(", ")}`,
    );
  }

  if (grant.repositorySelection !== "selected") {
    fail(
      "all_repositories_selection_forbidden",
      `Collection App installation must use "Only select repositories" (found "${String(grant.repositorySelection)}")`,
    );
  }

  return Object.freeze({
    zeroMutationPermissions: true,
    selectedRepositoriesOnly: true,
    repositorySelection: grant.repositorySelection,
    hasOrganizationProjectsRead: grant.permissions.organization_projects === "read",
    grantedPermissions: Object.freeze(Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)))),
  });
}

/**
 * Ensures the emitted capability receipt contains zero credentials, private keys, or raw tokens.
 */
export function sanitizeCanaryReceipt(receipt, sensitiveValues = []) {
  const cloned = structuredClone(receipt);
  assertNoSecretLeak(cloned, sensitiveValues);
  return cloned;
}

/**
 * Runs the full canary verification workflow against an approved public repository:
 *   1. Protected-host REST canary (apps/pipeline/src/github-source-canary.mjs: scan + reuse)
 *   2. Authoritative zero-mutation permission check from installation token grant metadata
 *   3. Read-only GraphQL probe confirming databaseId, isPrivate === false, and Projects v2 read
 */
export async function executeSourceCanary({
  appId,
  privateKey,
  installationId,
  repositoryId,
  repositorySlug,
  organization = DEFAULT_ORGANIZATION,
  issueNumber,
  issueId,
  prNumber,
  prId,
  runId = `canary-${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`,
  maxPages = 10,
  checkpointDir = null,
  authorityDir = null,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  signal = undefined,
}) {
  if (String(appId ?? "").trim() === FORBIDDEN_DISCORD_BRIDGE_APP_ID) {
    fail("forbidden_reused_bridge_app", "Refusing Discord bridge GitHub App ID 6066864");
  }
  if (
    !Number.isSafeInteger(installationId) ||
    installationId < 1 ||
    !Number.isSafeInteger(repositoryId) ||
    repositoryId < 1 ||
    !Number.isSafeInteger(issueNumber) ||
    issueNumber < 1 ||
    !Number.isSafeInteger(issueId) ||
    issueId < 1 ||
    !Number.isSafeInteger(prNumber) ||
    prNumber < 1 ||
    !Number.isSafeInteger(prId) ||
    prId < 1
  ) {
    fail(
      "invalid_canary_targets",
      "Canary installation, repository, issue, and PR identifiers must be positive integers",
    );
  }
  if (typeof organization !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(organization)) {
    fail("invalid_canary_targets", "Invalid GitHub organization login");
  }
  if (typeof repositorySlug !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repositorySlug)) {
    fail("invalid_canary_targets", "Canary repository slug must be owner/name");
  }
  const [owner, name] = repositorySlug.split("/");
  if (name === "." || name === "..") {
    fail("invalid_canary_targets", "Canary repository name must not use dot path segments");
  }
  if (owner !== organization) {
    fail("organization_mismatch", `Canary repository slug must belong to ${organization}`);
  }

  let tempRoot = null;
  let activeCheckpointDir = checkpointDir;
  let activeAuthorityDir = authorityDir;
  if (!activeCheckpointDir || !activeAuthorityDir) {
    tempRoot = await mkdtemp(join(tmpdir(), "leaderboard-source-canary-"));
    activeCheckpointDir = join(tempRoot, "checkpoints");
    activeAuthorityDir = join(tempRoot, "checkpoint-authority");
    await mkdir(activeCheckpointDir, { mode: 0o700 });
    await mkdir(activeAuthorityDir, { mode: 0o700 });
    await chmod(activeCheckpointDir, 0o700);
    await chmod(activeAuthorityDir, 0o700);
  } else {
    activeCheckpointDir = assertPrivateDirectoryMode(activeCheckpointDir, "canary checkpoint directory");
    activeAuthorityDir = assertPrivateDirectoryMode(activeAuthorityDir, "canary authority directory");
    assertDisjointPaths(activeCheckpointDir, activeAuthorityDir, "canary checkpoint and authority");
  }

  const sourcePool = `installation:${installationId}`;
  const mintedTokens = new Set();
  const tokenProvider = createGithubAppTokenProvider({
    appId: String(appId),
    privateKey,
    installationIds: [installationId],
    repositoryIdsByInstallation: new Map([[installationId, [repositoryId]]]),
    fetch: fetchImpl,
    now,
  });
  const trackingFetch = async (input, init) => {
    const hdrs = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const auth = hdrs.get("authorization");
    const match = auth ? /^Bearer\s+(\S+)$/i.exec(auth.trim()) : null;
    if (match?.[1]) mintedTokens.add(match[1]);
    return fetchImpl(input, init);
  };
  const authAwareFetch = tokenProvider.createAuthAwareFetch(trackingFetch);
  let authorized = true;

  const host = {
    request: {
      runId,
      source: sourcePool,
      repository: {
        id: repositoryId,
        installationId,
        slug: repositorySlug,
      },
      history: { number: issueNumber, id: issueId },
      reviews: { number: prNumber, id: prId },
      scanMode: "refresh",
      apiOrigin: GITHUB_API_ORIGIN,
      apiVersion: DEFAULT_API_VERSION,
      maxPages,
    },
    async authorize() {
      return authorized;
    },
    assertAuthorized() {
      return authorized;
    },
    async open() {
      const checkpoints = new FileCheckpointStore(activeCheckpointDir, {
        tombstoneDirectory: activeAuthorityDir,
      });
      return {
        checkpoints,
        token: async (source) => {
          const t = await tokenProvider.token(source);
          if (t) mintedTokens.add(t);
          return t;
        },
        fetch: authAwareFetch,
        async close() {
          // FileCheckpointStore requires no explicit file descriptor close.
        },
      };
    },
  };

  try {
    // 1. Mint installation token and verify zero write/admin or forbidden permissions BEFORE reading source data
    const initialToken = await tokenProvider.token(sourcePool);
    if (initialToken) mintedTokens.add(initialToken);
    const grant = tokenProvider.getLastGrantMetadata(sourcePool);
    const permissionAudit = verifyReadOnlyPermissions(grant);

    // 2. Run official protected-host REST canary (scan + reuse phases)
    const canaryReport = await runGithubSourceCanary(host, signal ? { signal } : {});

    // 3. Run read-only GraphQL probe using the same read-only client + installation token
    const graphqlClient = new GithubReadClient({
      apiOrigin: GITHUB_API_ORIGIN,
      apiVersion: DEFAULT_API_VERSION,
      checkpoints: new FileCheckpointStore(activeCheckpointDir, {
        tombstoneDirectory: activeAuthorityDir,
      }),
      token: async (source) => {
        const t = await tokenProvider.token(source);
        if (t) mintedTokens.add(t);
        return t;
      },
      fetch: authAwareFetch,
      maxRetries: 0,
      now,
    }).forRepository(repositoryId);

    const graphqlProbe = permissionAudit.hasOrganizationProjectsRead
      ? GRAPHQL_REPO_AND_PROJECTS_PROBE
      : GRAPHQL_REPO_ONLY_PROBE;
    const gqlData = await graphqlClient.graphql(sourcePool, graphqlProbe, { owner, name }, () => {
      if (!authorized) throw new Error("unauthorized");
    });

    const repoNode = gqlData?.repository;
    if (!repoNode || repoNode.databaseId !== repositoryId || repoNode.isPrivate !== false) {
      fail("graphql_public_repository_unverified", "GraphQL probe did not verify public repository identity");
    }
    const projectsTotalCount = permissionAudit.hasOrganizationProjectsRead
      ? (gqlData?.organization?.projectsV2?.totalCount ?? null)
      : null;

    const issueEventsResult = canaryReport.passes[0]?.results.find((r) => r.kind === "issue_events") ?? null;
    const pullReviewsResult = canaryReport.passes[0]?.results.find((r) => r.kind === "pull_reviews") ?? null;

    const receipt = {
      schemaVersion: CANARY_RECEIPT_SCHEMA_VERSION,
      checkedAt: new Date(now()).toISOString(),
      apiOrigin: GITHUB_API_ORIGIN,
      apiVersion: DEFAULT_API_VERSION,
      repository: {
        id: repositoryId,
        installationId,
        slug: repositorySlug,
        visibility: "public",
        defaultBranch: typeof repoNode.defaultBranchRef?.name === "string" ? repoNode.defaultBranchRef.name : null,
      },
      capabilities: {
        restRepositoryRead: true,
        restIssueEventsRead: issueEventsResult !== null,
        restIssueEventsObserved: Boolean(
          canaryReport.state === "observed" && issueEventsResult && Number(issueEventsResult.records) > 0,
        ),
        restPullReviewsRead: pullReviewsResult !== null,
        restPullReviewsObserved: Boolean(
          canaryReport.state === "observed" && pullReviewsResult && Number(pullReviewsResult.records) > 0,
        ),
        graphqlRepositoryRead: true,
        graphqlOrganizationProjectsRead:
          permissionAudit.hasOrganizationProjectsRead && Number.isSafeInteger(projectsTotalCount),
        zeroMutationPermissions: permissionAudit.zeroMutationPermissions,
        selectedRepositoriesOnly: permissionAudit.selectedRepositoriesOnly,
        repositorySelection: permissionAudit.repositorySelection,
        grantedPermissions: permissionAudit.grantedPermissions,
      },
      graphqlSummary: {
        issueTotalCount: Number.isSafeInteger(repoNode.issues?.totalCount) ? repoNode.issues.totalCount : null,
        pullRequestTotalCount: Number.isSafeInteger(repoNode.pullRequests?.totalCount)
          ? repoNode.pullRequests.totalCount
          : null,
        organizationProjectsCount: Number.isSafeInteger(projectsTotalCount) ? projectsTotalCount : null,
      },
      canaryState: canaryReport.state,
      canaryReport,
      sourceEnabled: false,
    };

    const sensitiveValues = [...mintedTokens, typeof privateKey === "string" ? privateKey : null].filter(Boolean);
    return sanitizeCanaryReceipt(receipt, sensitiveValues);
  } finally {
    authorized = false;
    tokenProvider.invalidateAll();
    if (tempRoot) {
      await rm(tempRoot, { recursive: true, force: true });
    }
  }
}

export function parseCanaryCliArgs(argv) {
  const values = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (
      !flag ||
      !value ||
      value.startsWith("--") ||
      ![
        "--installation-id",
        "--repo-id",
        "--repo-slug",
        "--organization",
        "--issue-number",
        "--issue-id",
        "--pr-number",
        "--pr-id",
        "--run-id",
        "--max-pages",
        "--checkpoint-dir",
        "--authority-dir",
        "--output",
      ].includes(flag)
    ) {
      fail("invalid_cli_args", `Invalid or missing argument near ${String(flag ?? "")}`);
    }
    values[flag] = value;
  }

  const positiveInt = (flag, fallback = null) => {
    const raw = values[flag];
    if (raw === undefined) {
      if (fallback !== null) return fallback;
      fail("invalid_cli_args", `Required flag missing: ${flag}`);
    }
    if (!/^[1-9]\d*$/.test(raw)) fail("invalid_cli_args", `${flag} must be a positive integer`);
    const num = Number(raw);
    if (!Number.isSafeInteger(num)) fail("invalid_cli_args", `${flag} out of range`);
    return num;
  };

  if (!values["--repo-slug"]) fail("invalid_cli_args", "Required flag missing: --repo-slug");

  return {
    installationId: positiveInt("--installation-id"),
    repositoryId: positiveInt("--repo-id"),
    repositorySlug: values["--repo-slug"],
    organization: values["--organization"] ?? DEFAULT_ORGANIZATION,
    issueNumber: positiveInt("--issue-number"),
    issueId: positiveInt("--issue-id"),
    prNumber: positiveInt("--pr-number"),
    prId: positiveInt("--pr-id"),
    runId: values["--run-id"],
    maxPages: positiveInt("--max-pages", 10),
    checkpointDir: values["--checkpoint-dir"] ?? null,
    authorityDir: values["--authority-dir"] ?? null,
    outputPath: values["--output"] ?? null,
  };
}

function readPrivateKeyNoFollow(keyPath) {
  assertPrivateFileMode(keyPath, [0o600, 0o640], "GITHUB_APP_PRIVATE_KEY_PATH");
  let fd;
  try {
    fd = openSync(keyPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch {
    fail("missing_app_credentials", "GITHUB_APP_PRIVATE_KEY_PATH is unreadable");
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > 65_536) {
      fail("missing_app_credentials", "GITHUB_APP_PRIVATE_KEY_PATH is invalid");
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

async function main(argv = process.argv.slice(2)) {
  assertNoDiscordBridgeReuse(process.env);
  const args = parseCanaryCliArgs(argv);
  const appId = process.env.GITHUB_APP_ID;
  const keyPath = process.env.GITHUB_APP_PRIVATE_KEY_PATH;
  if (!appId || !keyPath) {
    fail("missing_app_credentials", "GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_PATH are required");
  }
  const privateKey = readPrivateKeyNoFollow(keyPath);

  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);

  try {
    const receipt = await executeSourceCanary({
      appId,
      privateKey,
      ...args,
      signal: controller.signal,
    });
    const serialized = `${JSON.stringify(receipt, null, 2)}\n`;
    assertNoSecretLeak(serialized, [privateKey]);
    if (args.outputPath) {
      await writeOutputNoFollow(args.outputPath, serialized, 0o640);
      console.info(`Wrote sanitized capability receipt to ${args.outputPath}`);
    } else {
      process.stdout.write(serialized);
    }
    if (receipt.canaryState !== "observed") {
      process.exitCode = 2;
    }
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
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
    const safeCode =
      error instanceof SourceCanaryWrapperError
        ? error.code
        : error instanceof GithubAppAuthError
          ? error.code
          : error instanceof GithubClientError
            ? `github_${error.outcome.kind}`
            : error instanceof Error && error.message.startsWith("source_canary_")
              ? error.message
              : "source_canary_wrapper_failed";
    console.error(`run-source-canary: ${safeCode}`);
    process.exitCode = 1;
  });
}
