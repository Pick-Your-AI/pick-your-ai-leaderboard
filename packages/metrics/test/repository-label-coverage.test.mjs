import assert from "node:assert/strict";
import test from "node:test";
import { classifyLabelerActor, computeRepositoryLabelCoverage, isAreaLabel } from "../dist/index.js";

test("open_items_area_coverage computes exact public issue/PR counts, coverage share, and separates pya-triage-jev[bot] from people", () => {
  const result = computeRepositoryLabelCoverage({
    repository: "Pick-Your-AI/pick-your-ai-website",
    visibility: "public",
    snapshotAt: "2026-12-21T16:00:00Z",
    items: [
      {
        number: 477,
        kind: "issue",
        state: "open",
        title: "CSP bar",
        url: "https://github.com/Pick-Your-AI/pick-your-ai-website/issues/477",
        labels: ["bug", "area:website"],
        areaLabelEvents: [
          {
            label: "area:website",
            actor: { login: "CompleteDotTech", type: "User" },
            occurredAt: "2026-12-16T00:00:00Z",
          },
        ],
      },
      {
        number: 475,
        kind: "issue",
        state: "open",
        title: "Deploy order",
        url: "https://github.com/Pick-Your-AI/pick-your-ai-website/issues/475",
        labels: ["area:ci"],
        areaLabelEvents: [
          {
            label: "area:ci",
            actor: { login: "pya-triage-jev[bot]", type: "Bot" },
            occurredAt: "2026-12-16T01:00:00Z",
          },
        ],
      },
      {
        number: 514,
        kind: "pull_request",
        state: "open",
        title: "Neutrality policy",
        url: "https://github.com/Pick-Your-AI/pick-your-ai-website/pull/514",
        labels: ["area:docs"],
        areaLabelEvents: [
          {
            label: "area:docs",
            actor: { login: "github-actions[bot]", type: "Bot" },
            occurredAt: "2026-12-21T00:00:00Z",
          },
        ],
      },
      {
        number: 441,
        kind: "issue",
        state: "open",
        title: "Sitemap",
        url: "https://github.com/Pick-Your-AI/pick-your-ai-website/issues/441",
        labels: ["enhancement"],
        owners: ["CompleteDotTech"],
      },
    ],
  });

  const cov = result.open_items_area_coverage;
  assert.equal(cov.metricId, "open_items_area_coverage");
  assert.equal(cov.rankingEligible, false);
  assert.equal(cov.contributorCredit, false);
  assert.equal(cov.openItems, 4);
  assert.equal(cov.openIssues, 3);
  assert.equal(cov.openPullRequests, 1);
  assert.equal(cov.coveredItems, 3);
  assert.equal(cov.coveredIssues, 2);
  assert.equal(cov.coveredPullRequests, 1);
  assert.equal(cov.coverageShare, 0.75);
  assert.deepEqual(cov.labelerBreakdown, {
    human: 1,
    triageJevBot: 1,
    otherAutomation: 1,
    unknown: 0,
  });
  assert.equal(classifyLabelerActor({ login: "pya-triage-jev[bot]", type: "User" }), "triage_jev_bot");
});

test("open_items_area_coverage rejects private repositories, confidence scores, and never enables ranking", () => {
  assert.throws(
    () =>
      computeRepositoryLabelCoverage({
        repository: "Pick-Your-AI/internal-discussion",
        visibility: "private",
        snapshotAt: "2026-12-21T16:00:00Z",
        items: [],
      }),
    /Only public repositories/,
  );

  assert.throws(
    () =>
      computeRepositoryLabelCoverage({
        repository: "Pick-Your-AI/pick-your-ai-website",
        visibility: "public",
        snapshotAt: "2026-12-21T16:00:00Z",
        items: [
          {
            number: 1,
            kind: "issue",
            state: "open",
            title: "Test",
            url: "https://github.com/Pick-Your-AI/pick-your-ai-website/issues/1",
            labels: ["area:ci"],
            areaLabelEvents: [
              { label: "area:ci", actor: { login: "pya-triage-jev[bot]", type: "Bot" }, confidenceScore: 0.91 },
            ],
          },
        ],
      }),
    /Forbidden model confidence/,
  );
});

test("open_items_needing_triage lists only open public items lacking area:* labels with source URLs and owners", () => {
  const result = computeRepositoryLabelCoverage({
    repository: "Pick-Your-AI/pick-your-ai-android",
    visibility: "public",
    snapshotAt: "2026-12-21T16:00:00Z",
    items: [
      {
        number: 951,
        kind: "issue",
        state: "open",
        title: "Parallelize KVM",
        url: "https://github.com/Pick-Your-AI/pick-your-ai-android/issues/951",
        labels: ["area:ci", "priority:p2"],
      },
      {
        number: 900,
        kind: "issue",
        state: "open",
        title: "Unlabeled issue",
        url: "https://github.com/Pick-Your-AI/pick-your-ai-android/issues/900",
        labels: ["type:docs"],
        owners: ["CompleteDotTech"],
      },
      {
        number: 850,
        kind: "pull_request",
        state: "open",
        title: "Docs PR",
        url: "https://github.com/Pick-Your-AI/pick-your-ai-android/pull/850",
        labels: [],
      },
    ],
  });

  const needs = result.open_items_needing_triage;
  assert.equal(needs.metricId, "open_items_needing_triage");
  assert.equal(needs.rankingEligible, false);
  assert.equal(needs.contributorCredit, false);
  assert.equal(needs.count, 2);
  assert.deepEqual(needs.items, [
    {
      number: 850,
      kind: "pull_request",
      title: "Docs PR",
      url: "https://github.com/Pick-Your-AI/pick-your-ai-android/pull/850",
      owners: [],
    },
    {
      number: 900,
      kind: "issue",
      title: "Unlabeled issue",
      url: "https://github.com/Pick-Your-AI/pick-your-ai-android/issues/900",
      owners: ["CompleteDotTech"],
    },
  ]);
});

test("open_items_needing_triage excludes closed or area-labeled items, rejects private or confidence-bearing inputs, and returns null share on empty repo", () => {
  const empty = computeRepositoryLabelCoverage({
    repository: "Pick-Your-AI/pick-your-ai-website",
    visibility: "public",
    snapshotAt: "2026-12-21T16:00:00Z",
    items: [
      {
        number: 10,
        kind: "issue",
        state: "closed",
        title: "Closed unlabeled",
        url: "https://github.com/Pick-Your-AI/pick-your-ai-website/issues/10",
        labels: [],
      },
    ],
  });

  assert.equal(empty.open_items_area_coverage.openItems, 0);
  assert.equal(empty.open_items_area_coverage.coverageShare, null);
  assert.equal(empty.open_items_needing_triage.count, 0);
  assert.deepEqual(empty.open_items_needing_triage.items, []);
});

test("open_items_area_coverage skips non-area:* label events and counts area:* events rather than unique items", () => {
  assert.equal(isAreaLabel("area:web"), true);
  assert.equal(isAreaLabel("  AREA:ci "), true);
  assert.equal(isAreaLabel("area:"), false);
  assert.equal(isAreaLabel("bug"), false);
  assert.equal(isAreaLabel(null), false);
  assert.equal(isAreaLabel(undefined), false);

  const result = computeRepositoryLabelCoverage({
    repository: "Pick-Your-AI/pick-your-ai-website",
    visibility: "public",
    snapshotAt: "2026-12-23T23:00:00Z",
    items: [
      {
        number: 600,
        kind: "issue",
        state: "open",
        title: "Non-area events only",
        url: "https://github.com/Pick-Your-AI/pick-your-ai-website/issues/600",
        labels: ["area:web", "bug"],
        areaLabelEvents: [
          { label: "bug", actor: { login: "CompleteDotTech", type: "User" } },
          { label: "area:", actor: { login: "pya-triage-jev[bot]", type: "Bot" } },
          { label: null, actor: { login: "github-actions[bot]", type: "Bot" } },
        ],
      },
      {
        number: 601,
        kind: "issue",
        state: "open",
        title: "Multi-event area item",
        url: "https://github.com/Pick-Your-AI/pick-your-ai-website/issues/601",
        labels: ["area:web", "area:ci"],
        areaLabelEvents: [
          { label: "area:web", actor: { login: "CompleteDotTech", type: "User" } },
          { label: "area:ci", actor: { login: "pya-triage-jev[bot]", type: "Bot" } },
        ],
      },
      {
        number: 602,
        kind: "pull_request",
        state: "open",
        title: "Covered without events",
        url: "https://github.com/Pick-Your-AI/pick-your-ai-website/pull/602",
        labels: ["area:docs"],
      },
    ],
  });

  const cov = result.open_items_area_coverage;
  assert.equal(cov.openItems, 3);
  assert.equal(cov.coveredItems, 3);
  assert.deepEqual(cov.labelerBreakdown, {
    human: 1,
    triageJevBot: 1,
    otherAutomation: 0,
    unknown: 0,
  });
});
