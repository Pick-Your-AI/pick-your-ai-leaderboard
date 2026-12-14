import assert from "node:assert/strict";
import test from "node:test";
import { normalizeGithubObservation } from "../../github/dist/index.js";
import { getMetricDefinition, getMetricUi, selectMetricView } from "../dist/index.js";
import fixture from "../../github/test/fixtures/engineering.json" with { type: "json" };

const metricId = "commit_attributed_lines";
const parent = "b".repeat(40);
const revision = "c".repeat(40);
const integratedAt = "2026-10-07T10:00:00Z";
const commit = {
  family: "commit",
  repository: { id: 2, slug: "synthetic-owner/repository", visibility: "public", defaultBranch: "main" },
  proof: { verified: true, isSynthetic: true, source: "github_rest", revision },
  occurredAt: integratedAt,
  observedAt: "2026-10-08T10:00:00Z",
  payload: {
    sha: revision,
    html_url: "https://github.com/synthetic-owner/repository/commit/" + revision,
    parents: [{ sha: parent }],
    author: fixture.author,
    committer: fixture.merger,
  },
  integration: {
    before: parent,
    after: revision,
    canonicalChangeId: "synthetic-commit-integration",
    targetBranch: "main",
    defaultBranch: "main",
    commitShas: [revision],
    diff: {
      before: parent,
      after: revision,
      complete: true,
      files: [{ path: "src/synthetic.ts", additions: 7, deletions: 3 }],
    },
  },
};

function assertWithheld(result) {
  assert.equal(result.isSynthetic, true);
  assert.deepEqual(
    result.facts.filter((fact) => fact.metricId === metricId),
    [],
  );
  assert.equal(
    result.evidence.some(({ contribution }) => contribution.metricIds.includes(metricId)),
    false,
  );
}

test("a pinned nonmerge integration supplies commit credit and withholds commit-attributed lines", () => {
  const result = normalizeGithubObservation(commit);
  assert.deepEqual(
    result.facts
      .filter((fact) => fact.metricId === "commits_integrated")
      .map(({ actorId, role, state, occurredAt, quantity }) => ({ actorId, role, state, occurredAt, quantity })),
    [
      {
        actorId: "101",
        role: "author",
        state: "observed",
        occurredAt: "2026-10-07T10:00:00.000Z",
        quantity: undefined,
      },
    ],
  );
  assert.deepEqual(
    result.participation.map(({ actorId, role }) => [actorId, role]),
    [
      ["101", "author"],
      ["202", "committer"],
    ],
  );
  assert.equal(result.physicalDiff?.complete, true);
  assert.equal(result.physicalDiff?.changed, 10);
  assertWithheld(result);
});

test("a squash and linked coauthor preserve participation and withhold individual line values", () => {
  const result = normalizeGithubObservation({
    ...commit,
    verifiedCoauthors: [{ actor: fixture.reviewer, verificationReceipt: "synthetic-coauthor-link" }],
    lineage: [
      {
        relation: "squash_of",
        sourceIds: ["synthetic-original-a", "synthetic-original-b"],
        targetId: revision,
        evidenceIds: ["synthetic-squash-link"],
      },
    ],
  });
  assert.deepEqual(
    result.participation.map(({ actorId, role }) => [actorId, role]),
    [
      ["101", "author"],
      ["202", "committer"],
      ["303", "coauthor"],
    ],
  );
  assert.equal(result.lineage[0]?.relation, "squash_of");
  assertWithheld(result);
});

test("the metric selector withholds the definition-only commit-attributed lines view", () => {
  assert.equal(getMetricDefinition(metricId)?.source, "nonmerge commit diffs");
  const ui = getMetricUi(metricId);
  assert.equal(ui?.maturity, "definition_only");
  assert.deepEqual(ui.supported_combinations, []);
  assert.equal(ui.default_combination, null);
  assert.throws(() => selectMetricView(metricId), {
    message: "No supported selectable view for commit_attributed_lines",
  });
  assert.deepEqual(selectMetricView("pr_lines_changed"), { state: "qualified", date_basis: "acceptedAt" });
});
