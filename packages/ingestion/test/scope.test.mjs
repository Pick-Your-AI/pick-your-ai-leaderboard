import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { MAX_REPOSITORIES_PER_INSTALLATION, assertInstallationScope, scopeFromEnvironment } from "../dist/scope.js";
import { createWebhookHandler } from "../dist/webhook.js";
import { CollectionStore } from "../dist/collection.js";

const secret = "synthetic-scope-limit-test-secret-key";
const deliveryId = "00000000-0000-4000-8000-000000000638";
const bodyHash = "a".repeat(64);

function range(count, start = 1) {
  return Array.from({ length: count }, (_, index) => start + index);
}

function signedInstallationRequest(action, installationId = 1) {
  const body = JSON.stringify({
    action,
    installation: {
      id: installationId,
      app_id: 20,
      target_id: 42,
      target_type: "Organization",
      repository_selection: "selected",
    },
  });
  return new Request("https://synthetic.invalid/webhooks/github", {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "x-github-delivery": deliveryId,
      "x-github-event": "installation",
      "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    },
  });
}

test("MAX_REPOSITORIES_PER_INSTALLATION is fixed at 1000", () => {
  assert.equal(MAX_REPOSITORIES_PER_INSTALLATION, 1000);
});

test("scopeFromEnvironment enforces JSON shape, deduplication, and the 1,000-repository per-installation limit", () => {
  assert.throws(() => scopeFromEnvironment(undefined), /^Error: Missing scope$/);
  assert.throws(() => scopeFromEnvironment(""), /^Error: Missing scope$/);
  assert.throws(() => scopeFromEnvironment("{"), SyntaxError);

  for (const invalid of [
    "{}",
    "null",
    "[null]",
    "[[]]",
    JSON.stringify([{ installationId: 0, repositoryIds: [1] }]),
    JSON.stringify([{ installationId: -1, repositoryIds: [1] }]),
    JSON.stringify([{ installationId: 1.5, repositoryIds: [1] }]),
    JSON.stringify([{ installationId: "1", repositoryIds: [1] }]),
    JSON.stringify([{ installationId: 1, repositoryIds: "1" }]),
    JSON.stringify([{ installationId: 1, repositoryIds: [0] }]),
    JSON.stringify([{ installationId: 1, repositoryIds: [-2] }]),
    JSON.stringify([{ installationId: 1, repositoryIds: ["2"] }]),
    JSON.stringify([
      { installationId: 1, repositoryIds: [2] },
      { installationId: 1, repositoryIds: [3] },
    ]),
    JSON.stringify([{ installationId: 1, repositoryIds: range(1001) }]),
  ]) {
    assert.throws(() => scopeFromEnvironment(invalid), /^Error: Invalid scope$/);
  }

  assert.equal(scopeFromEnvironment("[]").size, 0);
  const emptyInstall = scopeFromEnvironment(JSON.stringify([{ installationId: 1, repositoryIds: [] }]));
  assert.equal(emptyInstall.get(1)?.size, 0);

  const exact = scopeFromEnvironment(JSON.stringify([{ installationId: 1, repositoryIds: range(1000) }]));
  assert.equal(exact.get(1)?.size, 1000);

  const deduped = scopeFromEnvironment(
    JSON.stringify([{ installationId: 1, repositoryIds: [...range(1000), ...range(50)] }]),
  );
  assert.equal(deduped.get(1)?.size, 1000);

  const multi = scopeFromEnvironment(
    JSON.stringify([
      { installationId: 1, repositoryIds: range(1000, 1) },
      { installationId: 2, repositoryIds: range(1000, 2001) },
    ]),
  );
  assert.equal(multi.size, 2);
  assert.equal(multi.get(1)?.size, 1000);
  assert.equal(multi.get(2)?.size, 1000);
});

test("assertInstallationScope allows empty and 1,000-repo scopes and rejects 1,001-repo scopes", () => {
  assert.doesNotThrow(() => assertInstallationScope(new Map()));
  assert.doesNotThrow(() => assertInstallationScope(new Map([[1, new Set()]])));
  assert.doesNotThrow(() => assertInstallationScope(new Map([[1, new Set(range(1000))]])));
  assert.throws(() => assertInstallationScope(new Map([[1, new Set(range(1001))]])), /^Error: Invalid scope$/);
});

test("createWebhookHandler rejects >1,000-repo scopes at construction and forwards 1,000 IDs on installation revocation", async () => {
  const store = { insert: async () => "accepted" };
  assert.throws(
    () => createWebhookHandler({ secrets: [secret], scope: new Map([[1, new Set(range(1001))]]), store }),
    /^Error: Invalid scope$/,
  );
  assert.doesNotThrow(() => createWebhookHandler({ secrets: [secret], scope: new Map(), store }));
  assert.doesNotThrow(() => createWebhookHandler({ secrets: [secret], scope: new Map([[1, new Set()]]), store }));

  const forwarded = [];
  const receive = createWebhookHandler({
    secrets: [secret],
    scope: new Map([[1, new Set(range(1000))]]),
    store,
    lifecycle: {
      suppress: async (id, hash, installationId, repositoryIds, reason) => {
        forwarded.push({ id, hash, installationId, repositoryIds, reason });
        return "accepted";
      },
    },
  });

  for (const action of ["deleted", "suspend"]) {
    const response = await receive(signedInstallationRequest(action));
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { status: "accepted" });
  }
  assert.equal(forwarded.length, 2);
  for (const call of forwarded) {
    assert.equal(call.installationId, 1);
    assert.equal(call.reason, "revoked");
    assert.equal(call.repositoryIds.length, 1000);
    assert.deepEqual(call.repositoryIds, range(1000));
  }
});

test("CollectionStore.suppress rejects 1,001 repositories pre-transaction and accepts 1,000 repositories", async () => {
  let transactions = 0;
  const queries = [];
  const db = {
    query: async (sql, params) => {
      queries.push({ sql, params });
      return { rows: [] };
    },
    transaction: async (run) => {
      transactions++;
      return run({
        query: async (sql, params) => {
          queries.push({ sql, params });
          if (sql.includes("INSERT INTO leaderboard_ingestion.lifecycle_receipts")) {
            return { rows: [{ delivery_id: params[0] }] };
          }
          return { rows: [] };
        },
      });
    },
  };
  const collection = new CollectionStore(db);

  await assert.rejects(
    () => collection.suppress(deliveryId, bodyHash, 1, range(1001), "revoked"),
    /^Error: invalid_lifecycle_scope$/,
  );
  assert.equal(transactions, 0);
  assert.equal(queries.length, 0);

  const result = await collection.suppress(deliveryId, bodyHash, 1, range(1000), "revoked");
  assert.equal(result, "accepted");
  assert.equal(transactions, 1);
  // 1 advisory lock + 1 lifecycle receipt insert + 1 installation update + 1000 repository_access upserts
  assert.equal(queries.length, 1003);
});
