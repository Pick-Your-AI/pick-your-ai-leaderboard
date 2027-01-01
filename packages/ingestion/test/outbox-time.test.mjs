import { test } from "node:test";
import assert from "node:assert/strict";
import { OutboxStore } from "../dist/index.js";

const binding = (cutoff) => ({
  configurationHash: "a".repeat(64),
  configurationVersion: "synthetic-v1",
  configurationRevision: 0,
  normalizationVersion: "issues-creation-dispatch.v1",
  policyVersion: "synthetic-v1",
  dataMode: "synthetic",
  cutoff,
});

const lease = {
  eventKey: "github:delivery:00000000-0000-4000-8000-000000000001",
  token: "00000000-0000-4000-8000-000000000002",
  attempt: 1,
  collectionRevision: 0,
  normalizationVersion: "issues-creation-dispatch.v1",
  observation: {},
  operation: {
    ...binding("2026-10-01T00:00:00.000Z"),
    operationKey: "b".repeat(64),
  },
};

const generations = [{ repositoryId: 2, generation: "1" }];

const unavailable = new OutboxStore({
  query() {
    assert.fail("database must not be reached");
  },
  transaction() {
    assert.fail("database must not be reached");
  },
});

async function assertInvalidDispatchTime(promise, label) {
  await assert.rejects(
    promise,
    (error) => {
      assert.ok(error instanceof Error, `${label}: expected Error`);
      assert.equal(error.name, "Error", `${label}: expected Error, got ${error.name}: ${error.message}`);
      assert.equal(error.message, "invalid_dispatch_time", `${label}: unexpected error message`);
      return true;
    },
    `${label}: expected invalid_dispatch_time rejection`,
  );
}

test("outbox claim and freeze reject out-of-range ISO-shaped timestamps with invalid_dispatch_time instead of RangeError", async () => {
  for (const cutoff of [
    "2026-99-99T00:00:00.000Z",
    "2026-13-01T00:00:00.000Z",
    "2026-00-01T00:00:00.000Z",
    "2026-01-00T00:00:00.000Z",
    "2026-01-32T00:00:00.000Z",
    "2026-01-01T25:00:00.000Z",
    "2026-01-01T00:60:00.000Z",
    "2026-01-01T00:00:60.000Z",
  ]) {
    await assertInvalidDispatchTime(unavailable.claim(binding(cutoff)), `claim(${cutoff})`);
    await assertInvalidDispatchTime(unavailable.freeze(lease, cutoff, generations), `freeze(${cutoff})`);
  }
});

test("outbox claim and freeze reject year 0000 timestamps before database access", async () => {
  for (const cutoff of ["0000-01-01T00:00:00.000Z", "0000-12-31T23:59:59.999Z"]) {
    await assertInvalidDispatchTime(unavailable.claim(binding(cutoff)), `claim(${cutoff})`);
    await assertInvalidDispatchTime(unavailable.freeze(lease, cutoff, generations), `freeze(${cutoff})`);
  }
});

test("outbox claim and freeze reject calendar rollovers and non-canonical timestamps before database access", async () => {
  for (const cutoff of [
    "2026-02-29T00:00:00.000Z",
    "2026-02-30T00:00:00.000Z",
    "2026-04-31T00:00:00.000Z",
    "2026-01-01T24:00:00.000Z",
    "",
    "2026-02-02",
    "2026-02-02T00:00:00Z",
    "2026-02-02T00:00:00+00:00",
    "2026-02-02T00:00:00.000+00:00",
    undefined,
    null,
    1700000000000,
  ]) {
    await assertInvalidDispatchTime(unavailable.claim(binding(cutoff)), `claim(${String(cutoff)})`);
    await assertInvalidDispatchTime(unavailable.freeze(lease, cutoff, generations), `freeze(${String(cutoff)})`);
  }
});

test("outbox claim and freeze admit valid canonical UTC timestamps including leap day and year 0001", async () => {
  let transactions = 0;
  const store = new OutboxStore({
    query() {
      assert.fail("unexpected direct query");
    },
    async transaction(work) {
      transactions++;
      return work({
        async query(sql, params) {
          if (sql.includes("SELECT operation,collection_revision FROM leaderboard_ingestion.outbox")) {
            return {
              rows: [{ operation: lease.operation, collection_revision: lease.collectionRevision }],
            };
          }
          if (sql.includes("SET observation_cutoff=COALESCE")) {
            return {
              rows: [{ observation_cutoff: params[2], source_generations: JSON.parse(params[3]) }],
            };
          }
          return { rows: [] };
        },
      });
    },
  });

  for (const cutoff of [
    "0001-01-01T00:00:00.000Z",
    "2024-02-29T23:59:59.999Z",
    "2026-10-01T00:00:00.000Z",
    "9999-12-31T23:59:59.999Z",
  ]) {
    const beforeClaim = transactions;
    assert.equal(await store.claim(binding(cutoff)), null);
    assert.equal(transactions, beforeClaim + 1);

    const beforeFreeze = transactions;
    const frozen = await store.freeze(lease, cutoff, generations);
    assert.equal(transactions, beforeFreeze + 1);
    assert.deepEqual(frozen, { cutoff, generations });
  }
});
