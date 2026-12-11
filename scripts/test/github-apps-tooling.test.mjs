import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  FORBIDDEN_DISCORD_BRIDGE_APP_ID,
  InventoryError,
  assertNoDiscordBridgeReuse,
  assertNoSecretLeak,
  buildSourceInventory,
  validateSourceInventory,
  writeOutputNoFollow,
} from "../build-source-inventory.mjs";
import {
  CANARY_RECEIPT_SCHEMA_VERSION,
  SourceCanaryWrapperError,
  executeSourceCanary,
  verifyReadOnlyPermissions,
} from "../run-source-canary.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const { privateKey: rsaPrivatePem, publicKey: rsaPublicPem } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

function buildMockInventoryFetch({ reposPage1, reposPage2 = [], projects = [] }) {
  return async (url, init) => {
    const u = new URL(String(url));
    assert.equal(u.origin, "https://api.github.com");

    if (u.pathname === "/orgs/Pick-Your-AI/repos") {
      const page = u.searchParams.get("page") ?? "1";
      if (page === "1") {
        const headers = { "content-type": "application/json" };
        if (reposPage2.length > 0) {
          headers.link = '<https://api.github.com/orgs/Pick-Your-AI/repos?type=public&per_page=100&page=2>; rel="next"';
        }
        return new Response(JSON.stringify(reposPage1), { status: 200, headers });
      }
      return new Response(JSON.stringify(reposPage2), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (u.pathname === "/graphql" && init?.method === "POST") {
      return new Response(
        JSON.stringify({
          data: {
            organization: {
              projectsV2: {
                nodes: projects,
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    return new Response(JSON.stringify({ message: "Not Found" }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  };
}

test("buildSourceInventory captures public repos and public Projects v2, filters private items, and omits secrets", async () => {
  const mockToken = "mock-inventory-bearer-token-9988776655";
  const mockFetch = buildMockInventoryFetch({
    reposPage1: [
      {
        id: 1002,
        full_name: "Pick-Your-AI/pick-your-ai-website",
        private: false,
        visibility: "public",
        default_branch: "main",
        archived: false,
      },
      {
        id: 1099,
        full_name: "Pick-Your-AI/internal-private-ops",
        private: true,
        visibility: "private",
        default_branch: "main",
        archived: false,
      },
    ],
    reposPage2: [
      {
        id: 1001,
        full_name: "Pick-Your-AI/pick-your-ai-leaderboard",
        private: false,
        visibility: "public",
        default_branch: "main",
        archived: false,
      },
    ],
    projects: [
      {
        id: "PVT_kwDO_PUBLIC_BOARD_1",
        number: 1,
        title: "Public Roadmap",
        public: true,
        closed: false,
        fields: {
          nodes: [{ id: "PVTSSF_status_01", name: "Status", dataType: "SINGLE_SELECT" }],
        },
      },
      {
        id: "PVT_kwDO_PRIVATE_BOARD_2",
        number: 2,
        title: "Internal Private Board",
        public: false,
        closed: false,
        fields: { nodes: [] },
      },
    ],
  });

  const doc = await buildSourceInventory({
    organization: "Pick-Your-AI",
    installationId: 77,
    token: mockToken,
    fetchImpl: mockFetch,
    now: () => Date.parse("2026-12-09T12:00:00.000Z"),
  });

  assert.equal(doc.schemaVersion, "leaderboard-host-config/v1");
  assert.equal(doc.organization, "Pick-Your-AI");
  assert.equal(doc.approvalReceipt, "PENDING_OWNER_APPROVAL_RECEIPT");
  assert.deepEqual(
    doc.repositories.map((r) => ({ id: r.id, slug: r.slug, visibility: r.visibility, defaultBranch: r.defaultBranch })),
    [
      { id: 1001, slug: "Pick-Your-AI/pick-your-ai-leaderboard", visibility: "public", defaultBranch: "main" },
      { id: 1002, slug: "Pick-Your-AI/pick-your-ai-website", visibility: "public", defaultBranch: "main" },
    ],
  );
  assert.equal(doc.inventory.projects.length, 1);
  assert.equal(doc.inventory.projects[0].id, "PVT_kwDO_PUBLIC_BOARD_1");
  assert.equal(doc.inventory.projects[0].public, true);

  // Confirm zero token material leaked anywhere in generated JSON
  const serialized = JSON.stringify(doc);
  assert.ok(!serialized.includes(mockToken));

  const validation = validateSourceInventory(doc);
  assert.equal(validation.valid, true);
  assert.equal(validation.repositoryCount, 2);
  assert.equal(validation.projectCount, 1);
});

test("buildSourceInventory and validateSourceInventory hard-reject private repos, private Projects, and secret leaks", async () => {
  const mockFetch = buildMockInventoryFetch({
    reposPage1: [
      {
        id: 1001,
        full_name: "Pick-Your-AI/pick-your-ai-leaderboard",
        private: false,
        visibility: "public",
        default_branch: "main",
        archived: false,
      },
      {
        id: 1099,
        full_name: "Pick-Your-AI/secret-repo",
        private: true,
        visibility: "private",
        default_branch: "main",
        archived: false,
      },
    ],
    projects: [
      {
        id: "PVT_kwDO_PRIVATE_99",
        number: 99,
        title: "Private Project",
        public: false,
        closed: false,
        fields: { nodes: [] },
      },
    ],
  });

  // Explicitly allowlisting a private repository must fail closed
  await assert.rejects(
    () =>
      buildSourceInventory({
        organization: "Pick-Your-AI",
        allowRepos: ["Pick-Your-AI/secret-repo"],
        token: "mock-token-value-123456",
        fetchImpl: mockFetch,
      }),
    (err) => err instanceof InventoryError && err.code === "private_repository_rejected",
  );

  // Explicitly allowlisting a private Project v2 must fail closed
  await assert.rejects(
    () =>
      buildSourceInventory({
        organization: "Pick-Your-AI",
        allowRepos: ["Pick-Your-AI/pick-your-ai-leaderboard"],
        allowProjects: ["PVT_kwDO_PRIVATE_99"],
        token: "mock-token-value-123456",
        fetchImpl: mockFetch,
      }),
    (err) => err instanceof InventoryError && err.code === "private_project_rejected",
  );

  // Offline validator rejects a tampered private repository entry
  assert.throws(
    () =>
      validateSourceInventory({
        schemaVersion: "leaderboard-host-config/v1",
        organization: "Pick-Your-AI",
        repositories: [
          {
            id: 1099,
            slug: "Pick-Your-AI/secret-repo",
            private: true,
            visibility: "private",
            defaultBranch: "main",
            families: ["issues"],
          },
        ],
        inventory: { projects: [] },
      }),
    (err) => err instanceof InventoryError && err.code === "private_repository_rejected",
  );

  // Secret leak detector catches leaked tokens and private keys
  assert.throws(
    () => assertNoSecretLeak({ note: "leaked-runtime-token-abcdef123456" }, ["leaked-runtime-token-abcdef123456"]),
    (err) => err instanceof InventoryError && err.code === "secret_leak_detected",
  );
  assert.throws(
    () => assertNoSecretLeak({ pem: rsaPrivatePem }),
    (err) => err instanceof InventoryError && err.code === "secret_leak_detected",
  );

  // Discord bridge App & OAuth Client ID reuse is strictly forbidden
  assert.throws(
    () => assertNoDiscordBridgeReuse({ GITHUB_APP_ID: FORBIDDEN_DISCORD_BRIDGE_APP_ID }),
    (err) => err instanceof InventoryError && err.code === "forbidden_reused_bridge_app",
  );
  const bridgeOauthId = ["Ov23li", "CQBvpEFQ", "BbqsfZ"].join("");
  assert.throws(
    () => assertNoDiscordBridgeReuse({ GITHUB_OAUTH_CLIENT_ID: bridgeOauthId }),
    (err) => err instanceof InventoryError && err.code === "forbidden_reused_bridge_oauth",
  );

  // Missing visibility field is rejected fail-closed (require explicit visibility === "public")
  await assert.rejects(
    () =>
      buildSourceInventory({
        organization: "Pick-Your-AI",
        allowRepos: ["Pick-Your-AI/ambiguous-repo"],
        skipProjects: true,
        fetchImpl: async () =>
          new Response(
            JSON.stringify([
              { id: 1055, full_name: "Pick-Your-AI/ambiguous-repo", private: false, default_branch: "main" },
            ]),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      }),
    (err) => err instanceof InventoryError && err.code === "private_repository_rejected",
  );

  // Specifying allowProjects without an auth token fails closed instead of silently returning []
  await assert.rejects(
    () =>
      buildSourceInventory({
        organization: "Pick-Your-AI",
        allowProjects: ["PVT_kwDO_PUBLIC_1"],
        fetchImpl: mockFetch,
      }),
    (err) => err instanceof InventoryError && err.code === "token_required_for_projects",
  );

  // Pagination beyond safety cap throws pagination_limit_exceeded instead of silently truncating
  await assert.rejects(
    () =>
      buildSourceInventory({
        organization: "Pick-Your-AI",
        skipProjects: true,
        fetchImpl: async (url) => {
          const page = Number(new URL(String(url)).searchParams.get("page") ?? "1");
          return new Response(
            JSON.stringify([
              {
                id: 5000 + page,
                full_name: `Pick-Your-AI/repo-${page}`,
                private: false,
                visibility: "public",
                default_branch: "main",
              },
            ]),
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                link: `<https://api.github.com/orgs/Pick-Your-AI/repos?type=public&per_page=100&page=${page + 1}>; rel="next"`,
              },
            },
          );
        },
      }),
    (err) => err instanceof InventoryError && err.code === "pagination_limit_exceeded",
  );

  // writeOutputNoFollow refuses to overwrite a symlink target
  const dir = await mkdtemp(join(tmpdir(), "inv-nofollow-"));
  try {
    const target = join(dir, "target.txt");
    await writeFile(target, "original", "utf8");
    const link = join(dir, "out.json");
    await symlink(target, link);
    await assert.rejects(
      () => writeOutputNoFollow(link, "{}\n"),
      (err) => err instanceof InventoryError && err.code === "unsafe_output_path",
    );
    assert.equal(await readFile(target, "utf8"), "original");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function buildCanaryFixtureFetch({
  repoPrivate = false,
  graphqlPrivate = false,
  permissions = {
    metadata: "read",
    contents: "read",
    issues: "read",
    pull_requests: "read",
    organization_projects: "read",
  },
  repositorySelection = "selected",
  mintedToken = "mock-canary-install-token-77-0123456789",
  nowMs = Date.now(),
} = {}) {
  let jwtVerified = false;
  const issueEventsPage1 = Array.from({ length: 100 }, (_, i) => ({
    id: 50_000 + i + 1,
    url: `https://api.github.com/repos/Pick-Your-AI/pick-your-ai-leaderboard/issues/events/${50_000 + i + 1}`,
    actor: { id: 8001 },
    event: "labeled",
    created_at: "2026-12-08T10:00:00Z",
  }));
  const issueEventsPage2 = [
    {
      id: 50_101,
      url: "https://api.github.com/repos/Pick-Your-AI/pick-your-ai-leaderboard/issues/events/50101",
      actor: { id: 8002 },
      event: "closed",
      created_at: "2026-12-08T11:00:00Z",
    },
  ];
  const prReviewsPage1 = Array.from({ length: 100 }, (_, i) => ({
    id: 60_000 + i + 1,
    pull_request_url: "https://api.github.com/repos/Pick-Your-AI/pick-your-ai-leaderboard/pulls/12",
    user: { id: 8001 },
    state: "COMMENTED",
    submitted_at: "2026-12-08T12:00:00Z",
  }));
  const prReviewsPage2 = [
    {
      id: 60_101,
      pull_request_url: "https://api.github.com/repos/Pick-Your-AI/pick-your-ai-leaderboard/pulls/12",
      user: { id: 8002 },
      state: "APPROVED",
      submitted_at: "2026-12-08T13:00:00Z",
    },
  ];

  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    assert.equal(u.origin, "https://api.github.com");
    const headers = new Headers(init?.headers);
    const quotaHeaders = {
      "content-type": "application/json",
      "x-ratelimit-resource": u.pathname === "/graphql" ? "graphql" : "core",
      "x-ratelimit-limit": "5000",
      "x-ratelimit-remaining": "4990",
      "x-ratelimit-used": "10",
      "x-ratelimit-reset": String(Math.floor(nowMs / 1000) + 3600),
    };

    if (u.pathname === "/app/installations/77/access_tokens" && init?.method === "POST") {
      const auth = headers.get("authorization") ?? "";
      assert.ok(auth.startsWith("Bearer "));
      const jwt = auth.slice("Bearer ".length);
      const parts = jwt.split(".");
      const verifier = createVerify("RSA-SHA256");
      verifier.update(`${parts[0]}.${parts[1]}`);
      verifier.end();
      assert.equal(verifier.verify(rsaPublicPem, Buffer.from(parts[2], "base64url")), true);
      jwtVerified = true;
      return new Response(
        JSON.stringify({
          token: mintedToken,
          expires_at: new Date(nowMs + 3_600_000).toISOString(),
          permissions,
          repository_selection: repositorySelection,
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }

    assert.equal(headers.get("authorization"), `Bearer ${mintedToken}`);

    if (u.pathname === "/repos/Pick-Your-AI/pick-your-ai-leaderboard") {
      return new Response(
        JSON.stringify({
          id: 2001,
          full_name: "Pick-Your-AI/pick-your-ai-leaderboard",
          private: repoPrivate,
          default_branch: "main",
        }),
        { status: 200, headers: quotaHeaders },
      );
    }
    if (u.pathname === "/repos/Pick-Your-AI/pick-your-ai-leaderboard/issues/11") {
      return new Response(JSON.stringify({ id: 9011, number: 11 }), { status: 200, headers: quotaHeaders });
    }
    if (u.pathname === "/repos/Pick-Your-AI/pick-your-ai-leaderboard/issues/11/events") {
      const page = u.searchParams.get("page");
      if (page === "1") {
        return new Response(JSON.stringify(issueEventsPage1), {
          status: 200,
          headers: {
            ...quotaHeaders,
            link: '<https://api.github.com/repos/Pick-Your-AI/pick-your-ai-leaderboard/issues/11/events?per_page=100&page=2>; rel="next"',
          },
        });
      }
      return new Response(JSON.stringify(issueEventsPage2), { status: 200, headers: quotaHeaders });
    }
    if (u.pathname === "/repos/Pick-Your-AI/pick-your-ai-leaderboard/pulls/12") {
      return new Response(JSON.stringify({ id: 9012, number: 12, base: { repo: { id: 2001 } } }), {
        status: 200,
        headers: quotaHeaders,
      });
    }
    if (u.pathname === "/repos/Pick-Your-AI/pick-your-ai-leaderboard/pulls/12/reviews") {
      const page = u.searchParams.get("page");
      if (page === "1") {
        return new Response(JSON.stringify(prReviewsPage1), {
          status: 200,
          headers: {
            ...quotaHeaders,
            link: '<https://api.github.com/repos/Pick-Your-AI/pick-your-ai-leaderboard/pulls/12/reviews?per_page=100&page=2>; rel="next"',
          },
        });
      }
      return new Response(JSON.stringify(prReviewsPage2), { status: 200, headers: quotaHeaders });
    }
    if (u.pathname === "/graphql" && init?.method === "POST") {
      return new Response(
        JSON.stringify({
          data: {
            repository: {
              databaseId: 2001,
              isPrivate: graphqlPrivate,
              defaultBranchRef: { name: "main" },
              issues: { totalCount: 120 },
              pullRequests: { totalCount: 85 },
            },
            organization: {
              projectsV2: { totalCount: 5 },
            },
          },
        }),
        { status: 200, headers: quotaHeaders },
      );
    }
    return new Response(JSON.stringify({ message: "Not Found" }), { status: 404, headers: quotaHeaders });
  };

  return { fetchImpl, wasJwtVerified: () => jwtVerified, mintedToken };
}

test("executeSourceCanary produces a sanitized capability receipt proving REST, GraphQL, events, reviews, and zero write permissions", async () => {
  const fixture = buildCanaryFixtureFetch();
  const receipt = await executeSourceCanary({
    appId: "991122",
    privateKey: rsaPrivatePem,
    installationId: 77,
    repositoryId: 2001,
    repositorySlug: "Pick-Your-AI/pick-your-ai-leaderboard",
    issueNumber: 11,
    issueId: 9011,
    prNumber: 12,
    prId: 9012,
    runId: "canary-fixture-001",
    maxPages: 10,
    fetchImpl: fixture.fetchImpl,
    now: () => Date.parse("2026-12-09T12:00:00.000Z"),
  });

  assert.equal(fixture.wasJwtVerified(), true);
  assert.equal(receipt.schemaVersion, CANARY_RECEIPT_SCHEMA_VERSION);
  assert.equal(receipt.sourceEnabled, false);
  assert.equal(receipt.canaryState, "observed");
  assert.equal(receipt.repository.visibility, "public");
  assert.equal(receipt.repository.defaultBranch, "main");
  assert.equal(receipt.capabilities.restRepositoryRead, true);
  assert.equal(receipt.capabilities.restIssueEventsRead, true);
  assert.equal(receipt.capabilities.restIssueEventsObserved, true);
  assert.equal(receipt.capabilities.restPullReviewsRead, true);
  assert.equal(receipt.capabilities.restPullReviewsObserved, true);
  assert.equal(receipt.capabilities.graphqlRepositoryRead, true);
  assert.equal(receipt.capabilities.graphqlOrganizationProjectsRead, true);
  assert.equal(receipt.capabilities.zeroMutationPermissions, true);
  assert.equal(receipt.capabilities.selectedRepositoriesOnly, true);
  assert.equal(receipt.graphqlSummary.organizationProjectsCount, 5);

  // Verify GraphQL omits organization.projectsV2 when organization_projects permission is absent
  let seenGraphqlQueryWithoutProjects = "";
  const noProjectsFixture = buildCanaryFixtureFetch({
    permissions: { metadata: "read", contents: "read", issues: "read", pull_requests: "read" },
  });
  const receiptWithoutProjects = await executeSourceCanary({
    appId: "991122",
    privateKey: rsaPrivatePem,
    installationId: 77,
    repositoryId: 2001,
    repositorySlug: "Pick-Your-AI/pick-your-ai-leaderboard",
    issueNumber: 11,
    issueId: 9011,
    prNumber: 12,
    prId: 9012,
    runId: "canary-fixture-no-proj",
    fetchImpl: async (url, init) => {
      if (new URL(String(url)).pathname === "/graphql") {
        seenGraphqlQueryWithoutProjects = String(init?.body ?? "");
      }
      return noProjectsFixture.fetchImpl(url, init);
    },
    now: () => Date.parse("2026-12-09T12:00:00.000Z"),
  });
  assert.ok(!seenGraphqlQueryWithoutProjects.includes("projectsV2"));
  assert.equal(receiptWithoutProjects.capabilities.graphqlOrganizationProjectsRead, false);
  assert.equal(receiptWithoutProjects.graphqlSummary.organizationProjectsCount, null);

  // Verify zero credentials or private keys leaked into the receipt
  const serialized = JSON.stringify(receipt);
  assert.ok(!serialized.includes(fixture.mintedToken));
  assert.ok(!serialized.includes("PRIVATE KEY"));
});

test("executeSourceCanary and verifyReadOnlyPermissions fail closed on write/forbidden permissions, private repos, and bridge App ID", async () => {
  // 1. Write permission rejected
  assert.throws(
    () =>
      verifyReadOnlyPermissions({
        installationId: 77,
        repositorySelection: "selected",
        permissions: { metadata: "read", contents: "read", issues: "write", pull_requests: "read" },
      }),
    (err) => err instanceof SourceCanaryWrapperError && err.code === "write_permission_detected",
  );

  // 2. Excluded permission (administration / secrets / members / security_events) rejected even if read-only
  for (const excluded of ["administration", "secrets", "members", "security_events"]) {
    assert.throws(
      () =>
        verifyReadOnlyPermissions({
          installationId: 77,
          repositorySelection: "selected",
          permissions: {
            metadata: "read",
            contents: "read",
            issues: "read",
            pull_requests: "read",
            [excluded]: "read",
          },
        }),
      (err) => err instanceof SourceCanaryWrapperError && err.code === "forbidden_permission_detected",
    );
  }

  // 3. Missing baseline read permission rejected
  assert.throws(
    () =>
      verifyReadOnlyPermissions({
        installationId: 77,
        repositorySelection: "selected",
        permissions: { metadata: "read", issues: "read", pull_requests: "read" },
      }),
    (err) => err instanceof SourceCanaryWrapperError && err.code === "missing_required_read_permission",
  );

  // 3b. repositorySelection !== "selected" ("all" or "unknown") fails closed
  for (const badSelection of ["all", "unknown"]) {
    assert.throws(
      () =>
        verifyReadOnlyPermissions({
          installationId: 77,
          repositorySelection: badSelection,
          permissions: { metadata: "read", contents: "read", issues: "read", pull_requests: "read" },
        }),
      (err) => err instanceof SourceCanaryWrapperError && err.code === "all_repositories_selection_forbidden",
    );
  }

  // 3c. Cross-organization or dot-segment canary targets fail closed before network calls
  await assert.rejects(
    () =>
      executeSourceCanary({
        appId: "991122",
        privateKey: rsaPrivatePem,
        installationId: 77,
        repositoryId: 2001,
        repositorySlug: "Other-Org/some-repo",
        issueNumber: 11,
        issueId: 9011,
        prNumber: 12,
        prId: 9012,
        fetchImpl: async () => {
          throw new Error("Should not reach network");
        },
      }),
    (err) => err instanceof SourceCanaryWrapperError && err.code === "organization_mismatch",
  );
  await assert.rejects(
    () =>
      executeSourceCanary({
        appId: "991122",
        privateKey: rsaPrivatePem,
        installationId: 77,
        repositoryId: 2001,
        repositorySlug: "Pick-Your-AI/..",
        issueNumber: 11,
        issueId: 9011,
        prNumber: 12,
        prId: 9012,
        fetchImpl: async () => {
          throw new Error("Should not reach network");
        },
      }),
    (err) => err instanceof SourceCanaryWrapperError && err.code === "invalid_canary_targets",
  );

  // 4. End-to-end canary fails closed if GitHub grants write permission
  const writeFixture = buildCanaryFixtureFetch({
    permissions: { metadata: "read", contents: "write", issues: "read", pull_requests: "read" },
  });
  await assert.rejects(
    () =>
      executeSourceCanary({
        appId: "991122",
        privateKey: rsaPrivatePem,
        installationId: 77,
        repositoryId: 2001,
        repositorySlug: "Pick-Your-AI/pick-your-ai-leaderboard",
        issueNumber: 11,
        issueId: 9011,
        prNumber: 12,
        prId: 9012,
        fetchImpl: writeFixture.fetchImpl,
      }),
    (err) => err instanceof SourceCanaryWrapperError && err.code === "write_permission_detected",
  );

  // 5. Private repository rejected by REST canary
  const privateFixture = buildCanaryFixtureFetch({ repoPrivate: true });
  await assert.rejects(
    () =>
      executeSourceCanary({
        appId: "991122",
        privateKey: rsaPrivatePem,
        installationId: 77,
        repositoryId: 2001,
        repositorySlug: "Pick-Your-AI/pick-your-ai-leaderboard",
        issueNumber: 11,
        issueId: 9011,
        prNumber: 12,
        prId: 9012,
        fetchImpl: privateFixture.fetchImpl,
      }),
    /source_canary_public_repository_unverified/,
  );

  // 6. Discord bridge App ID 6066864 rejected immediately without calling GitHub
  await assert.rejects(
    () =>
      executeSourceCanary({
        appId: FORBIDDEN_DISCORD_BRIDGE_APP_ID,
        privateKey: rsaPrivatePem,
        installationId: 77,
        repositoryId: 2001,
        repositorySlug: "Pick-Your-AI/pick-your-ai-leaderboard",
        issueNumber: 11,
        issueId: 9011,
        prNumber: 12,
        prId: 9012,
        fetchImpl: async () => {
          throw new Error("Should not reach network");
        },
      }),
    (err) => err instanceof SourceCanaryWrapperError && err.code === "forbidden_reused_bridge_app",
  );

  // 7. CLI fails closed on Discord bridge App ID and emits zero secret values
  const child = spawn(process.execPath, [join(REPO_ROOT, "scripts/run-source-canary.mjs")], {
    env: {
      PATH: process.env.PATH,
      GITHUB_APP_ID: FORBIDDEN_DISCORD_BRIDGE_APP_ID,
      GITHUB_OAUTH_CLIENT_SECRET: "must-never-leak-into-stderr-canary",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  const code = await new Promise((resolveExit) => child.once("exit", resolveExit));
  assert.equal(code, 1);
  assert.ok(!stderr.includes("must-never-leak-into-stderr-canary"));
});

test("docs/GITHUB_APPS_SETUP.md documents non-reuse, exact OAuth callback, empty scope, revocation, and least-privilege matrices", async () => {
  const doc = await readFile(join(REPO_ROOT, "docs/GITHUB_APPS_SETUP.md"), "utf8");
  for (const required of [
    "6066864",
    "Ov23liCQBvpEFQBbqsfZ",
    "Pick Your AI Leaderboard Collector",
    "Pick Your AI Leaderboard Sign-In",
    "https://leaderboard.pickyour.ai/webhooks/github",
    "https://leaderboard.pickyour.ai/controls/auth/callback",
    'scope=""',
    "DELETE https://api.github.com/applications/{client_id}/token",
    "204",
    "HTTP 202",
    "HTTP 303 See Other",
    "Only select repositories",
    "scripts/build-source-inventory.mjs",
    "scripts/run-source-canary.mjs",
    "GITHUB_WEBHOOK_SECRET_PREVIOUS",
  ]) {
    assert.ok(doc.includes(required), `docs/GITHUB_APPS_SETUP.md missing required section/token: ${required}`);
  }
});
