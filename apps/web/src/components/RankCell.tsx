import React from "react";

export function ordinal(rank: number): string {
  const suffix =
    rank % 10 === 1 && rank % 100 !== 11
      ? "st"
      : rank % 10 === 2 && rank % 100 !== 12
        ? "nd"
        : rank % 10 === 3 && rank % 100 !== 13
          ? "rd"
          : "th";
  return `${rank}${suffix}`;
}

/**
 * One rank, shown the same way on every board: "=3" for a shared rank, with a
 * spoken "Tied 3rd". It has no data dependencies, so the prototype and the
 * public API application can both use it without loading each other's code.
 */
export function RankCell({ row }: { row: { rank: number; tied: boolean } }) {
  return (
    <>
      <span aria-hidden="true">{row.tied ? `=${row.rank}` : row.rank}</span>
      <span className="visually-hidden">{row.tied ? `Tied ${ordinal(row.rank)}` : ordinal(row.rank)}</span>
    </>
  );
}
