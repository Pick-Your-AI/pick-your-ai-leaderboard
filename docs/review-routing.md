# Repository review routing

Refs #30. `.github/CODEOWNERS` routes metric, ingestion, UI/API, security and operations changes to the existing verified repository maintainer `@CompleteDotTech`. Repository admin permission for that account was read back on 2026-10-18. No other person or team is assigned by inference.

This is repository review routing, not a grant of access, an on-call assignment, production policy approval, accepted operational ownership or a response-time commitment. The maintainer can obtain specialist review before a decision. A review request is not an approval, and the author's own changes still require independent review. Do not represent a self-authored change as independently approved merely because its author is listed here.

## Coverage

- Metrics: `packages/metrics`, `packages/contracts`, canonical metric definitions and coverage mappings
- Ingestion: GitHub adapters, ingestion, pipeline and worker
- UI/API: public browser and service workspaces
- Security: protected controls and security reporting guidance
- Operations: infrastructure and repository configuration, including CODEOWNERS itself

The fallback covers every other repository path. Explicit specialty paths make review responsibilities discoverable without inventing unverified teams. Existing issue assignees and native ownership relationships remain authoritative for delivery work.

GitHub uses CODEOWNERS from the pull request's **base branch**, and automatically requests listed owners on eligible ready-for-review changes. Drafts do not trigger automatic owner requests. GitHub's normal author/reviewer restrictions still apply; routing does not create another independent reviewer account. Branch rules and required approvals are separate and are not changed by this file. See [GitHub's CODEOWNERS documentation](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners).

Before changing a handle or adding a team, verify that it exists and has repository write access; teams must also be visible. Preserve an owner for the review configuration itself. `tests/test_review_routing.py` checks the deliberately limited pattern syntax and representative specialty paths offline. A source test is not a claim that an actual review notification was delivered; after a routing change, inspect GitHub's CODEOWNERS errors and the next eligible PR's requested reviewers.

## Observed owner request

The first observation below answers the remaining acceptance criterion in #30 ("Metric policy changes request designated owner review"). It was read from GitHub on 2026-12-16 and is recorded here so the next routing change has a baseline to compare against.

| Check | Observation |
| --- | --- |
| CODEOWNERS parse errors | `GET /repos/Pick-Your-AI/pick-your-ai-leaderboard/codeowners/errors` returned `{"errors":[]}`. |
| Eligible change | [#598](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/pull/598) was opened ready for review (not a draft) on 2026-12-12 17:42:51 UTC by a repository member other than the routed maintainer. It changes only `packages/metrics/src/engine.ts` and `packages/metrics/test/engine.test.js`. |
| Base routing | The base revision [`dffe842`](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/blob/dffe842e64472f322e65a9e22d3c3781bbc3a98e/.github/CODEOWNERS#L8) routes `/packages/metrics/` to `@CompleteDotTech` on line 8. |
| Owner request | GitHub's timeline records the review request for `@CompleteDotTech` at 2026-12-12 17:42:52 UTC, one second after the PR opened, and labels it "as a code owner" with a link to that base-revision line 8. |

What this does and does not show:

- It shows GitHub parsed the file, matched the metrics rule on the base branch and requested the designated owner automatically for a change by another author.
- It does not show an approval, a branch rule that requires code-owner approval, or an independent reviewer. Those stay with the branch-protection and governance work described above.
- It is a single observation. Re-check the errors endpoint and one eligible PR's timeline after any CODEOWNERS change.

`tests/test_review_routing.py` pins the offline side of this: the observed paths resolve to the `/packages/metrics/` rule rather than the `*` fallback, and this section keeps citing the observed PR, the base revision and the errors endpoint.
