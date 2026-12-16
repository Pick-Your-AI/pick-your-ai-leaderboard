import type { Board } from "./client.ts";

type Row = Board["rows"][number];
type Result = Row["result"];

/** Plain words for each published value state; zero and missing values stay distinct. */
export const valueStateWords: Record<Result["state"], string> = {
  measured: "Measured",
  zero: "True zero: complete coverage and no eligible activity",
  partial: "Partial value, may be low",
  unsupported: "Not supported by this source",
  unknown: "Unknown",
  unavailable: "Unavailable",
};

export const coverageStateWords: Record<Result["coverage"]["state"], string> = {
  complete: "complete coverage",
  partial: "partial coverage",
  unknown: "coverage unknown",
  unavailable: "coverage unavailable",
};

/** The bold figure: the published number, or the state's own word when there is no number. */
export function resultHeadline(result: Result): string {
  if (result.value !== undefined) return result.value.toLocaleString(undefined, { maximumSignificantDigits: 21 });
  return result.state === "unsupported" ? "Not supported" : valueStateWords[result.state];
}

/** The reading after the figure: what kind of value it is and how complete its source was. */
export function resultExplanation(result: Result): string {
  if (result.state === "zero") return valueStateWords.zero;
  const coverage = coverageStateWords[result.coverage.state];
  if (result.value === undefined) return `Not counted as zero; ${coverage}`;
  return `${valueStateWords[result.state]}; ${coverage}`;
}

/**
 * Ranks shared by two or more loaded rows. The API publishes dense ranks, so equal
 * ranks are ties. A tie can continue on another cursor page, which this page cannot
 * see unless the caller supplies the previous page's last rank as `continuedRank`.
 */
export function tiedRanks(rows: readonly Pick<Row, "rank">[], continuedRank: number | null = null): Set<number> {
  const counts = new Map<number, number>();
  for (const { rank } of rows) if (rank !== null) counts.set(rank, (counts.get(rank) ?? 0) + 1);
  const ties = new Set([...counts].filter(([, count]) => count > 1).map(([rank]) => rank));
  if (continuedRank !== null && rows[0]?.rank === continuedRank) ties.add(continuedRank);
  return ties;
}
