import test from "node:test";
import assert from "node:assert/strict";
import { nextWallPollDelayMs } from "../src/remote/wall.ts";

test("nextWallPollDelayMs backs off on consecutive errors and caps at 300s", () => {
  assert.equal(nextWallPollDelayMs(0), 20_000);
  assert.equal(nextWallPollDelayMs(1), 40_000);
  assert.equal(nextWallPollDelayMs(2), 80_000);
  assert.equal(nextWallPollDelayMs(3), 160_000);
  assert.equal(nextWallPollDelayMs(4), 300_000);
  assert.equal(nextWallPollDelayMs(10), 300_000);
});
