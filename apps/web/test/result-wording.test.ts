import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Board } from "../src/remote/client.ts";
import {
  coverageStateWords,
  resultExplanation,
  resultHeadline,
  tiedRanks,
  valueStateWords,
} from "../src/remote/result-wording.ts";

type Result = Board["rows"][number]["result"];

function result(
  state: Result["state"],
  value: number | undefined,
  coverage: Result["coverage"]["state"] = "complete",
): Result {
  return {
    schemaVersion: "leaderboard/v1",
    metricId: "pr_merged",
    state,
    ...(value === undefined ? {} : { value }),
    coverage: {
      schemaVersion: "leaderboard/v1",
      state: coverage,
      source: "github_rest",
      scopeId: "synthetic-wording-scope",
      windowStart: "2026-10-01T00:00:00.000Z",
      windowEnd: "2026-10-18T00:00:00.000Z",
      knownStart: "2026-10-01T00:00:00.000Z",
      lastSuccessfulSync: "2026-10-18T00:00:00.000Z",
      sourceWatermark: "2026-10-18T00:00:00.000Z",
      missingPages: 0,
      permissionsMissing: [],
      sourceErrors: [],
    },
  };
}

test("every value and coverage state has plain words instead of an internal state name", () => {
  for (const [state, words] of [...Object.entries(valueStateWords), ...Object.entries(coverageStateWords)]) {
    assert.ok(words.length > 0, state);
    assert.doesNotMatch(words, /_/, `${state} must not show an internal identifier`);
  }
  assert.deepEqual(Object.keys(valueStateWords).sort(), [
    "measured",
    "partial",
    "unavailable",
    "unknown",
    "unsupported",
    "zero",
  ]);
  assert.deepEqual(Object.keys(coverageStateWords).sort(), ["complete", "partial", "unavailable", "unknown"]);
});

test("a true zero, a measured value and a partial value read differently", () => {
  assert.equal(resultHeadline(result("zero", 0)), "0");
  assert.equal(resultExplanation(result("zero", 0)), "True zero: complete coverage and no eligible activity");
  assert.equal(resultHeadline(result("measured", 14)), "14");
  assert.equal(resultExplanation(result("measured", 14)), "Measured; complete coverage");
  assert.equal(resultHeadline(result("partial", 3, "partial")), "3");
  assert.equal(resultExplanation(result("partial", 3, "partial")), "Partial value, may be low; partial coverage");
  assert.equal(resultHeadline(result("measured", 1234567)), (1234567).toLocaleString());
});

test("missing values name their state and are never presented as zero", () => {
  for (const [state, headline, coverage, explanation] of [
    ["unknown", "Unknown", "unknown", "Not counted as zero; coverage unknown"],
    ["unavailable", "Unavailable", "unavailable", "Not counted as zero; coverage unavailable"],
    ["unsupported", "Not supported", "partial", "Not counted as zero; partial coverage"],
  ] as const) {
    const missing = result(state, undefined, coverage);
    assert.equal(resultHeadline(missing), headline);
    assert.equal(resultExplanation(missing), explanation);
    assert.doesNotMatch(`${resultHeadline(missing)} ${resultExplanation(missing)}`, /\b0\b|True zero/);
  }
});

test("ties are ranks shared by loaded rows, independent of display order", () => {
  const rows = [{ rank: 1 }, { rank: 2 }, { rank: 3 }, { rank: 3 }, { rank: null }, { rank: null }];
  assert.deepEqual([...tiedRanks(rows)], [3]);
  assert.deepEqual([...tiedRanks([...rows].reverse())], [3]);
  // Unranked rows are never a tie, however many there are.
  assert.equal(tiedRanks([{ rank: null }, { rank: null }]).size, 0);
  assert.equal(tiedRanks([]).size, 0);
});

test("a rank continued from the previous page is a tie only when this page starts with it", () => {
  assert.deepEqual([...tiedRanks([{ rank: 3 }, { rank: 4 }], 3)], [3]);
  assert.equal(tiedRanks([{ rank: 4 }, { rank: 5 }], 3).size, 0);
  assert.equal(tiedRanks([{ rank: null }, { rank: 3 }], 3).size, 0);
  assert.equal(tiedRanks([], 3).size, 0);
});

test("board, profile and wall value cells all use the shared headline", () => {
  // The wall once rendered a missing value through its own number helper, so an
  // unavailable or unsupported result read "Unknown" there but not on the board.
  for (const file of ["App.tsx", "Wall.tsx"]) {
    const source = readFileSync(new URL(`../src/remote/${file}`, import.meta.url), "utf8");
    assert.match(source, /<strong>\{resultHeadline\((row\.)?result\)\}<\/strong>/, file);
    assert.doesNotMatch(source, /number\((row\.)?result\.value\)/, file);
  }
  for (const state of ["unavailable", "unsupported"] as const) {
    assert.notEqual(resultHeadline(result(state, undefined)), "Unknown", state);
  }
});
