import assert from "node:assert/strict";
import test, { before } from "node:test";
import { publicPhysicalContextSchema } from "@pick-your-ai/contracts";
import { board, selection, validateExport } from "../src/remote/client.ts";
import { parseCSVExport } from "../src/remote/csv-export.ts";
import { parseExportJSON } from "../src/remote/export-json.ts";
import { createPhysicalContextHarness, physicalSnapshotId } from "../../../tests/fixtures/physical-context.mjs";

let fixture;
before(async () => {
  const { app } = createPhysicalContextHarness();
  const query = `metric=pr_lines_added&snapshot=${physicalSnapshotId}`;
  try {
    const [boardResponse, jsonResponse, csvResponse] = await Promise.all([
      app.inject(`/api/v1/boards?${query}`),
      app.inject(`/api/v1/exports?${query}&format=json`),
      app.inject(`/api/v1/exports?${query}&format=csv`),
    ]);
    for (const response of [boardResponse, jsonResponse, csvResponse])
      assert.equal(response.statusCode, 200, response.body);

    const selected = selection(query);
    const boardDocument = boardResponse.json();
    const metric = boardDocument.metric;
    const row = boardDocument.rows[0];
    const [sample] = row.physicalContext.samples;
    assert.equal(sample.before.length, 40);
    assert.equal(sample.after.length, 40);
    assert.equal(row.result.value, 17);
    assert.doesNotThrow(() => board(boardDocument, selected));
    validateExport(parseExportJSON(jsonResponse.body), selected, metric);
    validateExport(parseCSVExport(csvResponse.body, metric, 20), selected, metric);
    fixture = { selected, board: boardDocument, metric, json: jsonResponse.body, csv: csvResponse.body };
  } finally {
    await app.close();
  }
});

// Rewrite actual quoted service cells; do not reuse the production CSV decoder.
function rewriteCSV(raw, mutate) {
  const rows = [],
    pattern = /"((?:[^"]|"")*)"(,|\r\n)/gy;
  let row = [];
  while (pattern.lastIndex < raw.length) {
    const match = pattern.exec(raw);
    assert.ok(match);
    row.push(match[1].replaceAll('""', '"'));
    if (match[2] === "\r\n") {
      rows.push(row);
      row = [];
    }
  }
  assert.equal(row.length, 0);
  assert.ok(rows.length >= 3);
  mutate(rows);
  return rows.map((cells) => cells.map((cell) => `"${cell.replaceAll('"', '""')}"`).join(",") + "\r\n").join("");
}
function replaceContext(raw, mutate) {
  return rewriteCSV(raw, (rows) => {
    const index = rows[0].indexOf("physical_context");
    assert.ok(index >= 0);
    const context = JSON.parse(rows[2][index]);
    mutate(context);
    rows[2][index] = JSON.stringify(context);
  });
}

for (const [beforeWidth, afterWidth] of [
  [64, 64],
  [40, 64],
  [64, 40],
])
  test(`physical ${beforeWidth}/${afterWidth} pins agree in the public schema, board, JSON and CSV`, () => {
    const mutate = (context) => {
      const sample = context.samples[0];
      sample.before = "b".repeat(beforeWidth);
      sample.after = "c".repeat(afterWidth);
      const base = sample.sourceUrl.replace(/\/pull\/[1-9]\d*$/, "/commit/");
      sample.beforeUrl = base + sample.before;
      sample.afterUrl = base + sample.after;
    };
    const changedBoard = structuredClone(fixture.board);
    mutate(changedBoard.rows[0].physicalContext);
    const changedJSON = JSON.parse(fixture.json);
    mutate(changedJSON.rows[0].physicalContext);
    const readers = [
      () => board(changedBoard, fixture.selected),
      () => validateExport(parseExportJSON(JSON.stringify(changedJSON)), fixture.selected, fixture.metric),
      () =>
        validateExport(
          parseCSVExport(replaceContext(fixture.csv, mutate), fixture.metric, 20),
          fixture.selected,
          fixture.metric,
        ),
    ];
    const admitted = beforeWidth === afterWidth;
    assert.equal(publicPhysicalContextSchema.safeParse(changedBoard.rows[0].physicalContext).success, admitted);
    for (const read of readers)
      if (admitted) assert.doesNotThrow(read);
      else assert.throws(read, /invalid_physical_context/);
    assert.equal(changedBoard.rows[0].result.value, fixture.board.rows[0].result.value);
    assert.deepEqual(changedBoard.rows[0].physicalContext.summary, fixture.board.rows[0].physicalContext.summary);
  });

const substitutions = [
  [
    "snapshot",
    (context) => {
      context.snapshotId = "another-synthetic-snapshot";
    },
  ],
  [
    "actor",
    (context) => {
      context.actorId = "202";
    },
  ],
  [
    "metric",
    (context) => {
      context.metricId = "pr_lines_removed";
    },
  ],
  [
    "policy",
    (context) => {
      context.policySignature = "a".repeat(64);
    },
  ],
  [
    "selected evidence",
    (context) => {
      context.samples[0].evidenceIds[0] = `gh:${"a".repeat(64)}`;
    },
  ],
  [
    "before URL",
    (context) => {
      context.samples[0].beforeUrl += "?latest=true";
    },
  ],
  [
    "same before/after revision",
    (context) => {
      context.samples[0].after = context.samples[0].before;
      context.samples[0].afterUrl = context.samples[0].beforeUrl;
    },
  ],
  [
    "future integration",
    (context) => {
      context.samples[0].integratedAt = "2026-10-20T00:00:00.000Z";
    },
  ],
  [
    "duplicate sample",
    (context) => {
      context.samples.push(structuredClone(context.samples[0]));
      context.sampleCount++;
      context.unitCount++;
    },
  ],
  [
    "unknown with retained counts",
    (context) => {
      context.state = "unknown";
      context.reason = "current_context_unavailable";
    },
  ],
  [
    "extra private provenance",
    (context) => {
      context.canonicalIntegrationId = "synthetic-private-unit";
    },
  ],
  [
    "coherent quantity substitution",
    (context) => {
      for (const bucket of ["raw", "eligible"]) {
        context.summary[bucket].additions++;
        context.summary.classes.source[bucket].additions++;
      }
      assert.equal(publicPhysicalContextSchema.safeParse(context).success, true);
    },
  ],
];
for (const [name, mutate] of substitutions)
  test(`${name} cannot replace a row's physical context in board, serialized JSON or CSV`, () => {
    const changedBoard = structuredClone(fixture.board);
    mutate(changedBoard.rows[0].physicalContext);
    assert.throws(() => board(changedBoard, fixture.selected), /invalid_physical_context/);
    const changedJSON = JSON.parse(fixture.json);
    mutate(changedJSON.rows[0].physicalContext);
    assert.throws(
      () => validateExport(parseExportJSON(JSON.stringify(changedJSON)), fixture.selected, fixture.metric),
      /invalid_physical_context/,
    );
    assert.throws(
      () =>
        validateExport(
          parseCSVExport(replaceContext(fixture.csv, mutate), fixture.metric, 20),
          fixture.selected,
          fixture.metric,
        ),
      /invalid_physical_context/,
    );
  });

test("serialized export context remains bound to its actual minimized source proof", () => {
  for (const change of [
    (proof) => {
      proof.repositoryId = "999";
    },
    (proof) => {
      proof.sourceUrl = proof.sourceUrl.replace(/\/pull\/\d+$/, "/pull/999");
    },
    (proof) => {
      proof.occurredAt = "2026-10-07T12:00:00.000Z";
    },
  ]) {
    const data = JSON.parse(fixture.json);
    change(data.evidence[0]);
    assert.throws(
      () => validateExport(parseExportJSON(JSON.stringify(data)), fixture.selected, fixture.metric),
      /invalid_physical_context/,
    );
    const csv = rewriteCSV(fixture.csv, (rows) => {
      const column = rows[0].indexOf("evidence"),
        evidence = JSON.parse(rows[2][column]);
      change(evidence[0]);
      rows[2][column] = JSON.stringify(evidence);
    });
    assert.throws(
      () => validateExport(parseCSVExport(csv, fixture.metric, 20), fixture.selected, fixture.metric),
      /invalid_physical_context/,
    );
  }
});

test("duplicate physical JSON keys and unexpected CSV columns are rejected before download acceptance", () => {
  const original = JSON.stringify(JSON.parse(fixture.json).rows[0].physicalContext);
  const duplicate = original.slice(0, -1) + ',"state":"available"}';
  assert.equal(fixture.json.split(original).length, 2);
  assert.throws(() => parseExportJSON(fixture.json.replace(original, duplicate)));
  const csv = rewriteCSV(fixture.csv, (rows) => {
    const column = rows[0].indexOf("physical_context");
    rows[2][column] = duplicate;
  });
  assert.throws(() => parseCSVExport(csv, fixture.metric, 20));
  assert.throws(() =>
    parseCSVExport(
      rewriteCSV(fixture.csv, (rows) => {
        rows[0].push("private_context");
        for (const row of rows.slice(1)) row.push("");
      }),
      fixture.metric,
      20,
    ),
  );
});

test("v4 explicit null stays unavailable and cannot silently remove its versioned context column", () => {
  const data = JSON.parse(fixture.json);
  data.rows[0].physicalContext = null;
  validateExport(parseExportJSON(JSON.stringify(data)), fixture.selected, fixture.metric);
  const csv = rewriteCSV(fixture.csv, (rows) => {
    rows[2][rows[0].indexOf("physical_context")] = "null";
  });
  validateExport(parseCSVExport(csv, fixture.metric, 20), fixture.selected, fixture.metric);
  delete data.rows[0].physicalContext;
  assert.throws(
    () => validateExport(parseExportJSON(JSON.stringify(data)), fixture.selected, fixture.metric),
    /invalid_export_response/,
  );
  assert.throws(() =>
    parseCSVExport(
      rewriteCSV(fixture.csv, (rows) => {
        const index = rows[0].indexOf("physical_context");
        for (const row of rows) row.splice(index, 1);
      }),
      fixture.metric,
      20,
    ),
  );
});
