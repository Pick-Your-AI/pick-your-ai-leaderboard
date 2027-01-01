import { test } from "node:test";
import assert from "node:assert/strict";
import { GithubReadClient } from "../dist/client.js";
import {
  MANDATORY_ACTOR_CAVEAT,
  OPEN_ISSUES_LABEL_SNAPSHOT_QUERY,
  OPEN_PULL_REQUESTS_LABEL_SNAPSHOT_QUERY,
  assertNoForbiddenModelFields,
  isAreaLabel,
  readRepositoryLabelSnapshot,
} from "../dist/repository-label-snapshot.js";
import { syntheticCheckpointStore } from "./synthetic-client.mjs";

const repository = { id: 1422897313, slug: "Pick-Your-AI/pick-your-ai-android" };
const cutoff = "2026-12-25T00:00:00Z";

function graphqlItem({
  kind = "issue",
  number,
  title = `Item ${number}`,
  labels = [],
  labelsHasNextPage = false,
  assignees = [],
  assigneesHasNextPage = false,
  events = [],
  timelineHasNextPage = false,
}) {
  return {
    number,
    title,
    url: `https://github.com/${repository.slug}/${kind === "issue" ? "issues" : "pull"}/${number}`,
    state: "OPEN",
    labels: {
      nodes: labels.map((name) => ({ name })),
      pageInfo: { hasNextPage: labelsHasNextPage },
    },
    assignees: {
      nodes: assignees.map((login) => ({ login })),
      pageInfo: { hasNextPage: assigneesHasNextPage },
    },
    timelineItems: {
      nodes: events,
      pageInfo: { hasNextPage: timelineHasNextPage },
    },
  };
}

function labeledEvent(label, createdAt, actor) {
  return {
    __typename: "LabeledEvent",
    createdAt,
    label: { name: label },
    actor,
  };
}

function createMockClient(responder, capturedQueries = []) {
  return new GithubReadClient({
    token: async () => "synthetic-read-token",
    checkpoints: syntheticCheckpointStore(),
    fetch: async (_url, init) => {
      const requestBody = JSON.parse(String(init?.body ?? "{}"));
      capturedQueries.push(requestBody.query);
      const data = responder(requestBody);
      return new Response(JSON.stringify({ data }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
}

test("GraphQL snapshot queries request strictly metadata and omit body, bodyText, comments and confidence fields", () => {
  for (const query of [OPEN_ISSUES_LABEL_SNAPSHOT_QUERY, OPEN_PULL_REQUESTS_LABEL_SNAPSHOT_QUERY]) {
    assert.doesNotMatch(query, /\bbody\b/i);
    assert.doesNotMatch(query, /\bbodyText\b/i);
    assert.doesNotMatch(query, /\bcomments\b/i);
    assert.doesNotMatch(query, /confidence|model_?score|threshold|classifier_?score/i);
  }
});

test("collects multi-page open issues and pull requests, classifies all 5 actor kinds, filters cutoff/area labels, and deduplicates", async () => {
  const capturedQueries = [];
  const client = createMockClient((req) => {
    const isIssues = req.query.includes("issues(states: [OPEN]");
    const after = req.variables.after ?? null;
    const repoMeta = {
      databaseId: repository.id,
      nameWithOwner: repository.slug,
      isPrivate: false,
      visibility: "PUBLIC",
    };

    if (isIssues && after === null) {
      return {
        repository: {
          ...repoMeta,
          issues: {
            nodes: [
              graphqlItem({
                kind: "issue",
                number: 12,
                title: "Issue covered by triage jev and human",
                labels: ["bug", "area:sync", "area:"],
                assignees: ["octocat"],
                events: [
                  labeledEvent("area:sync", "2026-12-24T12:00:00Z", {
                    __typename: "Bot",
                    login: "pya-triage-jev",
                    id: "BOT_1",
                    databaseId: 9001,
                  }),
                  labeledEvent("area:sync", "2026-12-24T13:00:00Z", {
                    __typename: "User",
                    login: "maintainer-one",
                    id: "USER_1",
                    databaseId: 101,
                  }),
                  labeledEvent("bug", "2026-12-24T14:00:00Z", {
                    __typename: "User",
                    login: "maintainer-one",
                    id: "USER_1",
                    databaseId: 101,
                  }),
                  labeledEvent("area:late", "2026-12-25T00:00:01Z", {
                    __typename: "User",
                    login: "post-cutoff-user",
                    id: "USER_9",
                    databaseId: 109,
                  }),
                ],
              }),
            ],
            pageInfo: { hasNextPage: true, endCursor: "issue-page-2" },
          },
        },
      };
    }

    if (isIssues && after === "issue-page-2") {
      return {
        repository: {
          ...repoMeta,
          issues: {
            nodes: [
              graphqlItem({
                kind: "issue",
                number: 12,
                title: "Issue covered by triage jev and human",
                labels: ["bug", "area:sync", "area:"],
                assignees: ["octocat"],
                events: [
                  labeledEvent("area:sync", "2026-12-24T12:00:00Z", {
                    __typename: "Bot",
                    login: "pya-triage-jev",
                    id: "BOT_1",
                    databaseId: 9001,
                  }),
                  labeledEvent("area:sync", "2026-12-24T13:00:00Z", {
                    __typename: "User",
                    login: "maintainer-one",
                    id: "USER_1",
                    databaseId: 101,
                  }),
                ],
              }),
              graphqlItem({
                kind: "issue",
                number: 5,
                title: "Issue needing triage",
                labels: ["enhancement"],
                assignees: [],
                events: [
                  labeledEvent("area:", "2026-12-24T10:00:00Z", {
                    __typename: "User",
                    login: "maintainer-one",
                    id: "USER_1",
                    databaseId: 101,
                  }),
                ],
              }),
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      };
    }

    return {
      repository: {
        ...repoMeta,
        pullRequests: {
          nodes: [
            graphqlItem({
              kind: "pull_request",
              number: 20,
              title: "PR with bot, reviewed service account, and deleted actor",
              labels: ["area:ui"],
              assignees: ["reviewer-b", "reviewer-a"],
              events: [
                labeledEvent("area:ui", "2026-12-24T08:00:00Z", {
                  __typename: "Bot",
                  login: "dependabot[bot]",
                  id: "BOT_2",
                  databaseId: 9002,
                }),
                labeledEvent("area:ui", "2026-12-24T09:00:00Z", {
                  __typename: "User",
                  login: "pya-ci-service",
                  id: "USER_SVC",
                  databaseId: 777,
                }),
                labeledEvent("area:ui", "2026-12-24T10:00:00Z", null),
                labeledEvent("area:ui", "2026-12-24T11:00:00Z", {
                  __typename: "Bot",
                  login: "pya-triage-jev[bot]",
                  id: "BOT_1",
                  databaseId: 9001,
                }),
              ],
            }),
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    };
  }, capturedQueries);

  const snapshot = await readRepositoryLabelSnapshot({
    client,
    repository,
    cutoff,
    reviewedServiceAccounts: [{ login: "pya-ci-service", databaseId: 777 }],
  });

  assert.equal(capturedQueries.length, 3);
  for (const query of capturedQueries) {
    assert.doesNotMatch(query, /\bbody\b|\bbodyText\b|\bcomments\b/i);
  }

  assert.equal(snapshot.schemaVersion, "repository-label-snapshot/v1");
  assert.equal(snapshot.repositoryId, repository.id);
  assert.equal(snapshot.repository, repository.slug);
  assert.equal(snapshot.visibility, "public");
  assert.equal(snapshot.snapshotAt, cutoff);
  assert.equal(snapshot.rankingEligible, false);
  assert.equal(snapshot.contributorCredit, false);
  assert.equal(snapshot.truncated, false);
  assert.deepEqual(snapshot.caveats, [MANDATORY_ACTOR_CAVEAT]);

  assert.deepEqual(
    snapshot.items.map((item) => [item.kind, item.number]),
    [
      ["issue", 5],
      ["issue", 12],
      ["pull_request", 20],
    ],
  );

  const issue5 = snapshot.items[0];
  assert.deepEqual(issue5.areaLabelEvents, []);
  assert.equal(isAreaLabel("area:"), false);
  assert.equal(isAreaLabel("area:sync"), true);

  const issue12 = snapshot.items[1];
  assert.deepEqual(
    issue12.areaLabelEvents.map((ev) => [ev.label, ev.occurredAt, ev.actorKind, ev.actor?.login]),
    [
      ["area:sync", "2026-12-24T12:00:00Z", "triage_jev_bot", "pya-triage-jev[bot]"],
      ["area:sync", "2026-12-24T13:00:00Z", "human", "maintainer-one"],
    ],
  );

  const pr20 = snapshot.items[2];
  assert.deepEqual(pr20.owners, ["reviewer-a", "reviewer-b"]);
  assert.deepEqual(
    pr20.areaLabelEvents.map((ev) => [ev.actorKind, ev.actor?.login ?? null, ev.actor?.serviceAccount ?? null]),
    [
      ["other_automation", "dependabot[bot]", false],
      ["other_automation", "pya-ci-service", true],
      ["unknown", null, null],
      ["triage_jev_bot", "pya-triage-jev[bot]", false],
    ],
  );
});

test("fails closed when repository is private, internal, mismatched ID, or mismatched slug", async () => {
  const cases = [
    { databaseId: repository.id, nameWithOwner: repository.slug, isPrivate: true, visibility: "PRIVATE" },
    { databaseId: repository.id, nameWithOwner: repository.slug, isPrivate: false, visibility: "INTERNAL" },
    { databaseId: repository.id + 1, nameWithOwner: repository.slug, isPrivate: false, visibility: "PUBLIC" },
    {
      databaseId: repository.id,
      nameWithOwner: "Pick-Your-AI/other-repo",
      isPrivate: false,
      visibility: "PUBLIC",
    },
  ];

  for (const repoMeta of cases) {
    const client = createMockClient((req) => {
      const field = req.query.includes("issues(states: [OPEN]") ? "issues" : "pullRequests";
      return {
        repository: {
          ...repoMeta,
          [field]: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
        },
      };
    });
    await assert.rejects(
      () => readRepositoryLabelSnapshot({ client, repository, cutoff }),
      /^Error: public_repository_visibility_unverified$/,
    );
  }
});

test("records explicit truncation caveats when nested labels, assignees, or timelineItems have hasNextPage=true", async () => {
  const client = createMockClient((req) => {
    const isIssues = req.query.includes("issues(states: [OPEN]");
    const repoMeta = {
      databaseId: repository.id,
      nameWithOwner: repository.slug,
      isPrivate: false,
      visibility: "PUBLIC",
    };
    if (isIssues) {
      return {
        repository: {
          ...repoMeta,
          issues: {
            nodes: [
              graphqlItem({
                kind: "issue",
                number: 7,
                labels: ["area:core"],
                labelsHasNextPage: true,
                assignees: ["owner-1"],
                assigneesHasNextPage: true,
                events: [],
                timelineHasNextPage: true,
              }),
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      };
    }
    return {
      repository: {
        ...repoMeta,
        pullRequests: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      },
    };
  });

  const snapshot = await readRepositoryLabelSnapshot({ client, repository, cutoff });
  assert.equal(snapshot.truncated, true);
  assert.equal(snapshot.caveats[0], MANDATORY_ACTOR_CAVEAT);
  assert.ok(snapshot.caveats.some((line) => line.includes("Labels pagination truncated") && line.includes("issue#7")));
  assert.ok(
    snapshot.caveats.some((line) => line.includes("Assignees pagination truncated") && line.includes("issue#7")),
  );
  assert.ok(
    snapshot.caveats.some(
      (line) => line.includes("LABELED_EVENT timeline pagination truncated") && line.includes("issue#7"),
    ),
  );
});

test("rejects recursive forbidden confidence, model_score, threshold, and classifier_score keys", async () => {
  for (const forbidden of [
    { nested: { triageConfidence: 0.91 } },
    { items: [{ meta: { model_score: 0.88 } }] },
    { rawThreshold: 0.7 },
    { details: [{ classifierScore: 0.5 }] },
  ]) {
    assert.throws(() => assertNoForbiddenModelFields(forbidden), /^Error: forbidden_model_output_detected$/);
  }

  for (const fieldName of ["triageConfidence", "model_score", "rawThreshold", "classifier_score"]) {
    const client = createMockClient((req) => {
      const field = req.query.includes("issues(states: [OPEN]") ? "issues" : "pullRequests";
      return {
        repository: {
          databaseId: repository.id,
          nameWithOwner: repository.slug,
          isPrivate: false,
          visibility: "PUBLIC",
          [field]: {
            nodes: [
              {
                ...graphqlItem({ kind: field === "issues" ? "issue" : "pull_request", number: 1 }),
                [fieldName]: 0.95,
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      };
    });
    await assert.rejects(
      () => readRepositoryLabelSnapshot({ client, repository, cutoff }),
      /^Error: forbidden_model_output_detected$/,
    );
  }
});
