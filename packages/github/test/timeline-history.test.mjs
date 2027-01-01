import assert from "node:assert/strict";
import test from "node:test";
import { syntheticCheckpointStore, syntheticRepositoryClient } from "./synthetic-client.mjs";
import {
  GithubReadClient,
  readTypedIssueHistory,
  typedHistoryRevision,
  createGithubEvidenceNormalizer,
} from "../dist/index.js";
const repository = { id: 2, slug: "synthetic-owner/repository", allowedProjectIds: ["PVT_allowed"] };
const subject = { id: "I_synthetic", url: `https://github.com/${repository.slug}/issues/1` };
const actor = { id: "U_synthetic", __typename: "User", databaseId: 3, login: "synthetic" };
const target = {
  id: "I_parent",
  url: `https://github.com/${repository.slug}/issues/2`,
  repository: { databaseId: 2, isPrivate: false },
};
const baseEvent = {
  id: "E_synthetic",
  __typename: "ParentIssueAddedEvent",
  actor,
  createdAt: "2026-10-01T00:00:00Z",
  parent: target,
};
const options = (client, family = "relationships") => ({
  client,
  source: "synthetic",
  repository,
  number: 1,
  family,
  scanId: "synthetic",
});
const clientFor = (event) => ({
  scanGraphql: async (scan) =>
    scan.select({
      repository: {
        databaseId: 2,
        isPrivate: false,
        issue: { ...subject, timelineItems: { nodes: [event], pageInfo: { hasNextPage: false, endCursor: null } } },
      },
    }).nodes,
});

test("native parent history normalizes explicit actors and preserves individual event identity", async () => {
  const client = clientFor(baseEvent);
  const [record] = await readTypedIssueHistory(options(client));
  const normalize = createGithubEvidenceNormalizer({
    client: syntheticRepositoryClient(repository.id, client),
    source: "synthetic",
    allowedRepositoryIds: [2],
    isSynthetic: true,
  });
  const input = {
    repository,
    family: "relationships",
    factKey: "synthetic",
    observedAt: "2026-10-02T00:00:00Z",
    policyVersion: "synthetic/v1",
    fact: {
      subjectId: record.event.id,
      sourceRevision: typedHistoryRevision(record),
      sourceUrl: subject.url,
      evidence: "observed_transition",
      actorId: "3",
      occurredAt: baseEvent.createdAt,
      state: "present",
    },
  };
  const out = await normalize(input);
  assert.equal(out.facts[0].metricId, "parent_child_links");
  assert.equal(out.facts[0].actorId, "3");
  assert.equal(out.observations[0].source, "github_graphql");
  assert.equal(out.facts[0].state, "observed");
});

test("foreign/private relationship endpoints remain unavailable", async () => {
  for (const repo of [
    { databaseId: 3, isPrivate: false },
    { databaseId: 2, isPrivate: true },
  ]) {
    await assert.rejects(
      readTypedIssueHistory(options(clientFor({ ...baseEvent, parent: { ...target, repository: repo } }))),
      /endpoint_not_authorized/,
    );
  }
});

test("Project status values are hydrated only after explicit public Project approval", async () => {
  let reads = 0;
  const event = {
    id: "E_project",
    __typename: "ProjectV2ItemStatusChangedEvent",
    wasAutomated: false,
    actor,
    createdAt: baseEvent.createdAt,
    project: { id: "PVT_other", public: true },
  };
  const client = {
    ...clientFor(event),
    graphql: async (_source, query) => {
      if (query.includes("... on ProjectV2 {")) return { node: { id: "PVT_allowed", public: true } };
      reads++;
      return { node: { ...event, previousStatus: "Todo", status: "Done" } };
    },
  };
  assert.deepEqual(await readTypedIssueHistory(options(client, "project_history")), []);
  assert.equal(reads, 0);
  event.project.id = "PVT_allowed";
  const [record] = await readTypedIssueHistory(options(client, "project_history"));
  assert.equal(reads, 1);
  const normalize = createGithubEvidenceNormalizer({
    client: syntheticRepositoryClient(repository.id, client),
    source: "synthetic",
    allowedRepositoryIds: [2],
    isSynthetic: true,
  });
  const out = await normalize({
    repository,
    family: "project_history",
    factKey: "synthetic",
    observedAt: "2026-10-02T00:00:00Z",
    policyVersion: "synthetic/v1",
    fact: {
      subjectId: record.event.id,
      historySubjectId: record.subject.id,
      sourceRevision: typedHistoryRevision(record),
      sourceUrl: subject.url,
      evidence: "observed_transition",
      actorId: "3",
      occurredAt: event.createdAt,
      state: "present",
    },
  });
  assert.equal(out.facts[0].metricId, "project_status_updates");
  assert.equal(out.facts[0].actorId, "3");
  assert.deepEqual(out.facts[0].eventContext.projects, ["PVT_allowed"]);
  event.wasAutomated = true;
  const [automated] = await readTypedIssueHistory(options(client, "project_history"));
  const automatedOutput = await normalize({
    repository,
    family: "project_history",
    factKey: "synthetic-auto",
    observedAt: "2026-10-02T00:00:00Z",
    policyVersion: "synthetic/v1",
    fact: {
      subjectId: automated.event.id,
      historySubjectId: automated.subject.id,
      sourceRevision: typedHistoryRevision(automated),
      sourceUrl: subject.url,
      evidence: "observed_transition",
      actorId: "3",
      occurredAt: event.createdAt,
      state: "present",
    },
  });
  assert.equal(automatedOutput.facts.length, 0);
  assert.match(automatedOutput.reasons[0], /not_human_credit/);
});

const projectEvent = (fields = {}) => ({
  id: "E_project",
  __typename: "ProjectV2ItemStatusChangedEvent",
  wasAutomated: false,
  actor,
  createdAt: baseEvent.createdAt,
  project: { id: "PVT_allowed", public: true },
  ...fields,
});

const projectHistoryClient = (
  events,
  { cached = false, detail = (event) => ({ ...event, previousStatus: "Todo", status: "Done" }) } = {},
) => {
  const hydrationQueries = [];
  const client = {
    scanGraphql: async (scan) =>
      cached
        ? events.map((value) => ({ event: structuredClone(value), subject: { ...subject } }))
        : scan.select({
            repository: {
              databaseId: 2,
              isPrivate: false,
              issue: {
                ...subject,
                timelineItems: {
                  nodes: structuredClone(events),
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          }).nodes,
    graphql: async (_source, query, variables) => {
      if (query.includes("... on ProjectV2 {")) return { node: { id: "PVT_allowed", public: true } };
      hydrationQueries.push(query);
      const matched = events.find((value) => value && typeof value === "object" && value.id === variables?.id);
      return { node: detail(matched ? structuredClone(matched) : null) };
    },
  };
  return { client, hydrationQueries };
};

test("project_history rejects unsupported or missing __typename on fresh and cached pages without hydrating", async (t) => {
  for (const type of [
    "CrossReferencedEvent",
    "ParentIssueAddedEvent",
    "NotAProjectEvent",
    "constructor",
    "",
    null,
    undefined,
  ]) {
    await t.test(String(type), async () => {
      for (const cached of [false, true]) {
        const { client, hydrationQueries } = projectHistoryClient([projectEvent({ __typename: type })], { cached });
        await assert.rejects(
          readTypedIssueHistory({ ...options(client, "project_history"), subjectId: subject.id }),
          /typed_history_event_unverified/,
        );
        assert.equal(hydrationQueries.length, 0);
      }
    });
  }
});

test("project_history applies the same event and project shape checks to fresh and cached pages", async (t) => {
  const malformedEvents = [
    ["null event", null],
    ["array event", []],
    ["missing event id", projectEvent({ id: undefined })],
    ["numeric event id", projectEvent({ id: 17 })],
    ["empty event id", projectEvent({ id: "" })],
    ["blank space event id", projectEvent({ id: "   " })],
    ["blank tab event id", projectEvent({ id: " \t" })],
    ["missing createdAt", projectEvent({ createdAt: undefined })],
    ["numeric createdAt", projectEvent({ createdAt: 17 })],
    ["missing wasAutomated", projectEvent({ wasAutomated: undefined })],
    ["string wasAutomated", projectEvent({ wasAutomated: "false" })],
    ["null wasAutomated", projectEvent({ wasAutomated: null })],
    ["missing actor", projectEvent({ actor: undefined })],
    ["string actor", projectEvent({ actor: "synthetic" })],
    ["array actor", projectEvent({ actor: [] })],
    ["actor missing __typename", projectEvent({ actor: { login: "synthetic" } })],
    ["actor blank __typename", projectEvent({ actor: { __typename: "  ", login: "synthetic" } })],
    ["actor non-positive databaseId", projectEvent({ actor: { ...actor, databaseId: 0 } })],
    ["actor unexpected key", projectEvent({ actor: { ...actor, type: "Bot" } })],
    ["array project.id", projectEvent({ project: { id: ["PVT_allowed"], public: true } })],
    ["numeric project.id", projectEvent({ project: { id: 123, public: true } })],
    ["empty project.id", projectEvent({ project: { id: "", public: true } })],
    ["blank project.id", projectEvent({ project: { id: " \t", public: true } })],
    ["non-boolean project.public", projectEvent({ project: { id: "PVT_allowed", public: "true" } })],
    ["missing project", projectEvent({ project: undefined })],
    ["string project", projectEvent({ project: "PVT_allowed" })],
    ["array project", projectEvent({ project: [] })],
  ];
  for (const [name, value] of malformedEvents) {
    await t.test(name, async () => {
      for (const cached of [false, true]) {
        const { client, hydrationQueries } = projectHistoryClient([value], { cached });
        await assert.rejects(
          readTypedIssueHistory({ ...options(client, "project_history"), subjectId: subject.id }),
          /typed_history_event_unverified/,
        );
        assert.equal(hydrationQueries.length, 0);
      }
    });
  }

  for (const cached of [false, true]) {
    const nullProject = projectHistoryClient([projectEvent({ project: null })], { cached });
    assert.deepEqual(
      await readTypedIssueHistory({ ...options(nullProject.client, "project_history"), subjectId: subject.id }),
      [],
    );
    assert.equal(nullProject.hydrationQueries.length, 0);

    const privateProject = projectHistoryClient([projectEvent({ project: { id: "PVT_allowed", public: false } })], {
      cached,
    });
    await assert.rejects(
      readTypedIssueHistory({ ...options(privateProject.client, "project_history"), subjectId: subject.id }),
      /project_public_scope_unverified/,
    );
    assert.equal(privateProject.hydrationQueries.length, 0);
  }
});

test("project_history hydration queries __typename and rejects mismatched __typename, actor, or detail shape", async (t) => {
  const valid = projectEvent();
  const reorderedActor = {
    login: actor.login,
    databaseId: actor.databaseId,
    __typename: actor.__typename,
    id: actor.id,
  };
  const okFixture = projectHistoryClient([valid], {
    cached: true,
    detail: (event) => ({ ...event, actor: reorderedActor, previousStatus: "Todo", status: "Done" }),
  });
  const [hydrated] = await readTypedIssueHistory({
    ...options(okFixture.client, "project_history"),
    subjectId: subject.id,
  });
  assert.equal(hydrated.event.__typename, "ProjectV2ItemStatusChangedEvent");
  assert.equal(okFixture.hydrationQueries.length, 1);
  assert.match(
    okFixture.hydrationQueries[0],
    /node\(id:\$id\)\s*\{\s*__typename\s+\.\.\.\s*on ProjectV2ItemStatusChangedEvent\s*\{/,
  );

  const graphqlActor = {
    __typename: actor.__typename,
    login: actor.login,
    id: actor.id,
    databaseId: actor.databaseId,
  };
  const prePrDetail = {
    id: valid.id,
    createdAt: valid.createdAt,
    wasAutomated: valid.wasAutomated,
    actor: graphqlActor,
    previousStatus: "Todo",
    status: "Done",
    project: { id: "PVT_allowed", public: true },
  };
  const prePrRecord = {
    event: { ...prePrDetail, __typename: "ProjectV2ItemStatusChangedEvent" },
    subject,
  };
  const prePrDigest = typedHistoryRevision(prePrRecord);
  const scanEvent = {
    __typename: "ProjectV2ItemStatusChangedEvent",
    id: valid.id,
    createdAt: valid.createdAt,
    wasAutomated: valid.wasAutomated,
    actor: graphqlActor,
    project: { id: "PVT_allowed", public: true },
  };
  for (const cached of [false, true]) {
    const digestFixture = projectHistoryClient([scanEvent], {
      cached,
      detail: () => ({ __typename: "ProjectV2ItemStatusChangedEvent", ...prePrDetail }),
    });
    const [digestRecord] = await readTypedIssueHistory({
      ...options(digestFixture.client, "project_history"),
      subjectId: subject.id,
    });
    assert.deepEqual(Object.keys(digestRecord.event), [
      "id",
      "createdAt",
      "wasAutomated",
      "actor",
      "previousStatus",
      "status",
      "project",
      "__typename",
    ]);
    assert.equal(JSON.stringify(digestRecord), JSON.stringify(prePrRecord));
    assert.equal(typedHistoryRevision(digestRecord), prePrDigest);
    const normalize = createGithubEvidenceNormalizer({
      client: syntheticRepositoryClient(repository.id, digestFixture.client),
      source: "synthetic",
      allowedRepositoryIds: [repository.id],
      isSynthetic: true,
    });
    const normalized = await normalize({
      repository,
      family: "project_history",
      factKey: "synthetic",
      observedAt: "2026-10-02T00:00:00Z",
      policyVersion: "synthetic/v1",
      fact: {
        subjectId: valid.id,
        historySubjectId: subject.id,
        sourceRevision: prePrDigest,
        sourceUrl: subject.url,
        evidence: "observed_transition",
        actorId: String(actor.databaseId),
        occurredAt: valid.createdAt,
        state: "present",
      },
    });
    assert.equal(normalized.facts.length, 1);
    assert.equal(normalized.facts[0].state, "observed");
  }

  for (const matchingActor of [null, { __typename: "Mannequin", login: "synthetic-mannequin" }]) {
    const eventWithActor = projectEvent({ actor: matchingActor });
    const fixture = projectHistoryClient([eventWithActor], { cached: true });
    const [record] = await readTypedIssueHistory({
      ...options(fixture.client, "project_history"),
      subjectId: subject.id,
    });
    assert.deepEqual(record.event.actor, matchingActor);
  }

  const badHydrations = [
    ["null detail", valid, () => null],
    ["array detail", valid, () => []],
    [
      "missing detail __typename",
      valid,
      (event) => ({ ...event, __typename: undefined, previousStatus: "Todo", status: "Done" }),
    ],
    [
      "wrong detail __typename",
      valid,
      (event) => ({ ...event, __typename: "Issue", previousStatus: "Todo", status: "Done" }),
    ],
    [
      "spoofed actor databaseId",
      valid,
      (event) => ({
        ...event,
        actor: { ...actor, databaseId: 999, login: "spoofed" },
        previousStatus: "Todo",
        status: "Done",
      }),
    ],
    [
      "mismatched actor id",
      valid,
      (event) => ({ ...event, actor: { ...actor, id: "U_other" }, previousStatus: "Todo", status: "Done" }),
    ],
    [
      "mismatched actor login",
      valid,
      (event) => ({ ...event, actor: { ...actor, login: "other-login" }, previousStatus: "Todo", status: "Done" }),
    ],
    [
      "mismatched actor __typename",
      valid,
      (event) => ({ ...event, actor: { ...actor, __typename: "Bot" }, previousStatus: "Todo", status: "Done" }),
    ],
    [
      "detail actor cleared to null",
      valid,
      (event) => ({ ...event, actor: null, previousStatus: "Todo", status: "Done" }),
    ],
    [
      "detail actor invented over null",
      projectEvent({ actor: null }),
      (event) => ({ ...event, actor, previousStatus: "Todo", status: "Done" }),
    ],
    [
      "detail actor missing",
      valid,
      (event) => ({ ...event, actor: undefined, previousStatus: "Todo", status: "Done" }),
    ],
    [
      "detail actor extra field",
      valid,
      (event) => ({ ...event, actor: { ...actor, type: "Bot" }, previousStatus: "Todo", status: "Done" }),
    ],
    [
      "detail project id array",
      valid,
      (event) => ({ ...event, project: { id: ["PVT_allowed"], public: true }, previousStatus: "Todo", status: "Done" }),
    ],
  ];
  for (const [name, sourceEvent, buildDetail] of badHydrations) {
    await t.test(name, async () => {
      for (const cached of [false, true]) {
        const { client } = projectHistoryClient([sourceEvent], { cached, detail: buildDetail });
        await assert.rejects(
          readTypedIssueHistory({ ...options(client, "project_history"), subjectId: subject.id }),
          /project_history_scope_unverified/,
        );
      }
    });
  }
});

test("malformed or duplicate resumed project_history checkpoints reject the entire history without hydrating", async () => {
  const good = projectEvent({ id: "E_good" });
  const bad = projectEvent({ id: "E_bad", __typename: "CrossReferencedEvent" });
  for (const events of [
    [good, bad],
    [bad, good],
  ]) {
    const { client, hydrationQueries } = projectHistoryClient(events, { cached: true });
    await assert.rejects(
      readTypedIssueHistory({ ...options(client, "project_history"), subjectId: subject.id }),
      /typed_history_event_unverified/,
    );
    assert.equal(hydrationQueries.length, 0);
  }

  const duplicate = projectHistoryClient([good, good], { cached: true });
  await assert.rejects(
    readTypedIssueHistory({ ...options(duplicate.client, "project_history"), subjectId: subject.id }),
    /typed_history_duplicate_event/,
  );
  assert.equal(duplicate.hydrationQueries.length, 0);
});

test("normalization independently rejects poisoned cached project_history events and actor hydration mismatches", async () => {
  const runNormalize = (events, detail) => {
    const { client } = projectHistoryClient(events, { cached: true, detail });
    const record = { event: { ...events[0], previousStatus: "Todo", status: "Done" }, subject };
    const normalize = createGithubEvidenceNormalizer({
      client: syntheticRepositoryClient(repository.id, client),
      source: "synthetic",
      allowedRepositoryIds: [repository.id],
      isSynthetic: true,
    });
    return normalize({
      repository,
      family: "project_history",
      factKey: "synthetic",
      observedAt: "2026-10-02T00:00:00Z",
      policyVersion: "synthetic/v1",
      fact: {
        subjectId: record.event.id,
        historySubjectId: subject.id,
        sourceRevision: typedHistoryRevision(record),
        sourceUrl: subject.url,
        evidence: "observed_transition",
        actorId: "3",
        occurredAt: record.event.createdAt,
        state: "present",
      },
    });
  };

  await assert.rejects(
    runNormalize([projectEvent({ __typename: "NotAProjectEvent" })]),
    /typed_history_event_unverified/,
  );
  await assert.rejects(
    runNormalize([projectEvent()], (event) => ({
      ...event,
      actor: { ...actor, databaseId: 999, login: "spoofed" },
      previousStatus: "Todo",
      status: "Done",
    })),
    /project_history_scope_unverified/,
  );
});

test("fresh scanGraphql rejects blank event ids before persisting a checkpoint", async () => {
  const trackedCheckpointStore = () => {
    const base = syntheticCheckpointStore();
    const saved = [];
    return {
      saved,
      load: (key) => base.load(key),
      save: async (key, value) => {
        saved.push({ scope: "root", key, value: structuredClone(value) });
        return base.save(key, value);
      },
      forRepository(repositoryId) {
        const scoped = base.forRepository(repositoryId);
        return {
          ...scoped,
          save: async (key, value) => {
            saved.push({ scope: repositoryId, key, value: structuredClone(value) });
            return scoped.save(key, value);
          },
        };
      },
    };
  };
  const makeClient = (checkpoints, event) =>
    new GithubReadClient({
      apiOrigin: "https://api.synthetic.invalid",
      token: async () => "synthetic-token",
      checkpoints,
      fetch: async (_url, request) => {
        const { query } = JSON.parse(request.body);
        const data = query.includes("... on ProjectV2 {")
          ? { node: { id: "PVT_allowed", public: true } }
          : query.includes("... on ProjectV2ItemStatusChangedEvent {") && query.includes("node(id:$id)")
            ? {
                node: {
                  __typename: "ProjectV2ItemStatusChangedEvent",
                  id: event.id,
                  createdAt: event.createdAt,
                  wasAutomated: event.wasAutomated,
                  actor: event.actor,
                  previousStatus: "Todo",
                  status: "Done",
                  project: event.project,
                },
              }
            : {
                repository: {
                  databaseId: repository.id,
                  isPrivate: false,
                  issue: {
                    ...subject,
                    timelineItems: { nodes: [event], pageInfo: { hasNextPage: false, endCursor: null } },
                  },
                },
              };
        return new Response(JSON.stringify({ data }), { headers: { "content-type": "application/json" } });
      },
    });

  for (const [family, validEvent, badEvent] of [
    ["relationships", baseEvent, { ...baseEvent, id: "   " }],
    ["project_history", projectEvent(), projectEvent({ id: "   " })],
  ]) {
    // Positive control: a valid scan persists a hashed scan checkpoint entry under repository scope.
    const validCheckpoints = trackedCheckpointStore();
    const validClient = makeClient(validCheckpoints, validEvent);
    const records = await readTypedIssueHistory({
      client: validClient.forRepository(repository.id),
      source: "synthetic",
      repository,
      number: 1,
      subjectId: subject.id,
      family,
      scanId: `valid-id-${family}`,
    });
    assert.equal(records.length, 1);
    assert.equal(validCheckpoints.saved.length, 1);
    assert.equal(validCheckpoints.saved[0].scope, repository.id);
    assert.match(validCheckpoints.saved[0].key, /^scan:[0-9a-f]{64}$/);
    const persisted = await validCheckpoints.forRepository(repository.id).load(validCheckpoints.saved[0].key);
    assert.equal(persisted?.complete, true);
    assert.equal(persisted?.items?.length, 1);

    // Negative case: a blank event id rejects before any checkpoint entry is persisted.
    const badCheckpoints = trackedCheckpointStore();
    const badClient = makeClient(badCheckpoints, badEvent);
    await assert.rejects(
      readTypedIssueHistory({
        client: badClient.forRepository(repository.id),
        source: "synthetic",
        repository,
        number: 1,
        subjectId: subject.id,
        family,
        scanId: `blank-id-${family}`,
      }),
      /typed_history_event_unverified/,
    );
    assert.deepEqual(badCheckpoints.saved, []);
  }
});
