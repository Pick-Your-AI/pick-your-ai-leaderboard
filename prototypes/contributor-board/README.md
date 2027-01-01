# Contributor board prototype

A single-file generator (`gen.py`, Python 3 standard library only) for a static board of
contributions across the Pick-Your-AI organization. It is a prototype, not the leaderboard app,
and it does not replace any metric in `docs/METRICS.md`.

Running instance: https://leaders.verdantbloom.bar (rebuilds hourly).

## How it counts

Every issue, PR, commit, comment and review comment becomes a node with
`node_id = sha256(kind ␟ normalized content ␟ sorted parent ids ␟ ref)`. The first time a content
hash appears, it scores 1 point. An exact repeat becomes an echo edge worth 0 points. Bots are
listed but never scored. Grades live in a separate `grades.json` that points at node ids and
never edits them. The page publishes a Merkle root over all node ids, so anyone can download
`graph.json`, re-hash it and compare.

## Render from a local cache

From this directory, point `STATE` at an existing cache. The generator writes
`index.html`, `board.json`, `graph.json` and, on the first run, `grades.json`.

    BUDGET=0 STATE=state python3 gen.py site
    cp -r brand favicon.svg gen.py site/

Environment: `ORG` (default `Pick-Your-AI`), `BUDGET` (live API calls per run, default 50),
`GITHUB_TOKEN` (optional; without it GitHub allows 60 calls an hour, so repos refresh in rotation
with ETag caching). `BUDGET=0` re-renders from the cache with no network calls.

## Brand

Styling uses only the brand kit's semantic tokens (`var(--color-*)`, `var(--font-*)`), so the
page follows the system light/dark preference. `brand/` holds files copied unmodified from
pick-your-ai-brand-kit v1.0.0: `tokens.css`, `fonts.css`, the four `.woff2` files with their OFL
licences, and `mark.svg`. `favicon.svg` is the kit favicon.

## Licence

`gen.py` is 0BSD, which is compatible with this repository's MIT licence. The brand files keep
their kit licences: MIT, and SIL OFL 1.1 for the fonts.
