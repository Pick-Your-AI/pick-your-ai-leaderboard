import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { harness, getBoard } from "./harness.mjs";

const diagnosticFailure = () => new Error("synthetic optional diagnostic failure");
const adapters = [
  [
    "asynchronously rejecting success",
    async () => {
      throw diagnosticFailure();
    },
  ],
  [
    "delayed rejecting success",
    () =>
      nextTurn().then(() => {
        throw diagnosticFailure();
      }),
  ],
  [
    "rejecting success thenable",
    () => ({
      then(_resolve, reject) {
        reject(diagnosticFailure());
      },
    }),
  ],
  [
    "throwing success then getter",
    () => ({
      get then() {
        throw diagnosticFailure();
      },
    }),
  ],
  [
    "synchronously throwing success",
    () => {
      throw diagnosticFailure();
    },
  ],
  ["unresolved success", (pending) => pending],
];

for (const [name, diagnostic] of adapters) {
  test(`${name} preserves one durable collection and publication`, async (t) => {
    const pending = Promise.withResolvers();
    const events = [];
    const receivers = [];
    const monitor = {
      success(event) {
        receivers.push(this);
        events.push(event);
        return diagnostic(pending.promise);
      },
      status: () => ({ state: "fresh", lagMs: 0, revision: null }),
    };
    const h = await harness(t, { monitor });
    let sourceReads = 0;
    const readPage = h.options.source.readPage.bind(h.options.source);
    h.options.source.readPage = (request) => {
      sourceReads++;
      return readPage(request);
    };
    let deadline;
    try {
      const result = await Promise.race([
        h.runtime.runOnce(),
        new Promise((_resolve, reject) => {
          deadline = setTimeout(() => reject(new Error("durable collection waited for diagnostics")), 15_000);
        }),
      ]);
      await nextTurn();
      assert.equal(result.state, "published");
      assert.equal(result.publications.length, 1);
      assert.equal(result.publications[0].changed, true);
      assert.equal(sourceReads, 1);
      assert.equal((await h.db.query("SELECT count(*)::int AS n FROM leaderboard_pipeline.snapshots")).rows[0].n, 1);
      assert.equal(events.filter((event) => event.stage === "collection").length, 1);
      assert.equal(events.filter((event) => event.stage === "publication").length, 1);
      assert.ok(receivers.every((receiver) => receiver === monitor));
      assert.ok(events.every((event) => Number.isFinite(event.latencyMs) && event.latencyMs >= 0));
      assert.deepEqual(
        (await getBoard(h.runtime)).rows.map((row) => [row.actorId, row.result.value]),
        [
          ["101", 1],
          ["102", 1],
        ],
      );
    } finally {
      clearTimeout(deadline);
      pending.resolve();
    }
  });
}
