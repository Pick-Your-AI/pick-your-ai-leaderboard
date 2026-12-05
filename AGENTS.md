# Contributor-recognition repository instructions

Read CONTRIBUTING.md, docs/DELIVERY_PLAN.md and the issue's acceptance gate before editing. This repository contains the delivery baseline and a tested local runtime. Remaining implementation and public-service acceptance are tracked separately; merged synthetic implementation does not establish a live service.

- Preserve live GitHub Assignees, issue types, native hierarchy, blocker links and contextual Project fields. Never infer ownership from the plan's owner-role text.
- Use planning/project-backlog.json as the scope baseline, and update metric/UI mappings when changing scope. GitHub remains authoritative for execution status. Do not reset progress from the initial baseline.
- Regenerate documents with `python scripts/render_docs.py`. Run `python scripts/validate_plan.py`, `python -m unittest discover -s tests -v` and `python scripts/render_docs.py --check` before reporting validation complete.
- Keep all 98 planned metric definitions and the full task map traceable unless an explicitly reviewed scope change alters them. Derived counts are generated; do not patch a count to hide missing work.
- Keep raw activity, accepted outcomes and reviewed recognition distinct. Unknown actors, timestamps, permissions and unavailable sources remain unknown. Never fabricate contribution evidence or a universal productivity score.
- Keep tests synthetic and separate from real evidence. Do not commit credentials, commit emails, private/customer content, raw downloads, assistant session receipts or large datasets.
- Research and imported builder contracts remain owned by the research repository. The leaderboard owns separate versioned contracts. Source collection must not mutate upstream issue or Project state.
- Runtime scaffold, GitHub App installation, hosting and deployment each have their own acceptance work. A planning CI pass is not a claim that the app exists or is live.
- Inherit machine-wide safety rules: never shut down or terminate WSL to recover this project. Preserve unrelated sessions and workloads.

## Decisions and escalation

For unresolved decisions, follow [CONTRIBUTING.md#routing-decisions](CONTRIBUTING.md#routing-decisions)
and the [canonical escalation guide](https://github.com/Pick-Your-AI/.github/blob/main/docs/governance/ESCALATION.md).
Refresh private routing evidence before choosing a recipient. Report unresolved
roles and failed or stale lookups explicitly; do not infer accepted ownership from
membership or access. Preserve the existing assignee, local gates and private-reporting
boundaries. Central links depend on the governance change merging; no automatic
routing, permission change or recurring job is enabled by these instructions.

## Automated review

Pullfrog reviews every pull request and every new issue in this repo, running
`deepseek-v4.1-flash-fast` through the Coral Bricks gateway. Two workflows:
`.github/workflows/pullfrog-review.yml` for pull requests and
`.github/workflows/pullfrog-issue-review.yml` for issues. Both post as `pullfrog[bot]`.

**Both reviewers are advisory.** Neither is a required check and neither blocks a merge.
Their threads still get resolved, but nobody waits on them and nobody has to act on a
finding.

Add the `no-review` label to a pull request or an issue to skip it. Pullfrog reviews a
pull request once, when it opens or becomes ready for review, so pushing a fix does not
trigger another round.

### Handling review feedback

1. Poll the pull request for new reviewer comments.
2. For each finding, decide whether it is real and in scope. Fix it if so. If it is not,
   say why in a reply (wrong, out of scope, or already handled) and move on.
3. Commit the fix and push.
4. Reply on the thread naming what changed (for example `fixed in <sha>`), or give the
   reason you are declining, then resolve the thread either way.

On issues, Pullfrog posts at most one comment, and only when something would change what
a maintainer does next. Most issues get no comment at all. It never labels, closes or
edits an issue, so there is nothing to resolve there.
