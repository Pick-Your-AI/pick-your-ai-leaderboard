import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import registry from "../src/v1/registry.json" with { type: "json" };
import matrix from "./fixtures/line-metric-coverage.json" with { type: "json" };
import inventory from "./fixtures/metric-source-semantics.json" with { type: "json" };

const definitions = new Map(
  registry.metrics.filter((metric) => metric.family === "lines").map((metric) => [metric.id, metric]),
);
const metricIds = [...definitions.keys()].sort();

test("the line metric fixture maps every registry source and unit in metric ID order", () => {
  assert.equal(matrix.family, "lines");
  assert.equal(matrix.synthetic, true);
  assert.deepEqual(
    matrix.metrics.map(({ metric_id }) => metric_id),
    metricIds,
  );
  for (const { metric_id, source, unit } of matrix.metrics) {
    const definition = definitions.get(metric_id);
    assert.deepEqual({ source, unit }, { source: definition.source, unit: definition.definition.unit }, metric_id);
  }
});

test("the line metric fixture verifies named cases and reports missing evidence", async (context) => {
  assert.equal(inventory.synthetic, true);
  const deferred = new Set(inventory.deferred.flatMap(({ metric_ids }) => metric_ids));
  const existing = new Map(
    inventory.existing_evidence.map(({ metric_id, path, positive_test, negative_test }) => [
      metric_id,
      { path, positive_test, negative_test },
    ]),
  );
  const missing = [];
  for (const { metric_id, evidence, gap } of matrix.metrics) {
    if (evidence === null) {
      assert.ok(gap?.trim(), "Missing evidence needs a reason for " + metric_id);
      missing.push({ metric_id, missing_cases: ["inclusion", "exclusion"], reason: gap });
      continue;
    }
    assert.deepEqual(evidence, existing.get(metric_id), "Evidence inventory changed for " + metric_id);
    const { path, positive_test, negative_test } = evidence;
    assert.notEqual(positive_test, negative_test, metric_id);
    assert.match(path, /^packages\/github\/test\/[a-z-]+\.test\.mjs$/);
    const source = await readFile(new URL("../../../" + path, import.meta.url), "utf8");
    const titles = Array.from(source.matchAll(/^test\(\s*("(?:[^"\\]|\\.)*")\s*,/gm), ([, name]) => JSON.parse(name));
    assert.ok(titles.includes(positive_test), "Missing inclusion test for " + metric_id);
    assert.ok(titles.includes(negative_test), "Missing exclusion test for " + metric_id);
  }
  assert.deepEqual(
    missing.map(({ metric_id }) => metric_id),
    metricIds.filter((id) => deferred.has(id)),
  );
  context.diagnostic(
    JSON.stringify({
      family: matrix.family,
      metrics: metricIds.length,
      mapped: metricIds.length - missing.length,
      missing_metrics: missing,
    }),
  );
});
