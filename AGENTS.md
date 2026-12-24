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

## Brand and styling

Pick Your AI's look is defined once, in the [brand kit](https://github.com/Pick-Your-AI/pick-your-ai-brand-kit). Follow it instead of inventing styles:

- **Colours:** use the kit's design tokens (`--color-*` from a vendored `tokens/tokens.css` that keeps its version header). Never add a colour that is not in the [palette](https://github.com/Pick-Your-AI/pick-your-ai-brand-kit/blob/main/colours.md); for a tint, `color-mix()` a token.
- **Type:** Space Grotesk, DM Sans and IBM Plex Mono through `--font-display`, `--font-body` and `--font-mono`, self-hosted. No Google Fonts or other font CDNs.
- **Logo and name:** copy logo files from the kit's [`logo/`](https://github.com/Pick-Your-AI/pick-your-ai-brand-kit/tree/main/logo) unchanged; never redraw, recolour or regenerate them. Write the name **Pick Your AI**, not "PickYour.AI" or "PickYourAI".
- **Accessibility:** light and dark themes, WCAG 2.2 AA contrast in both, a visible focus ring, and never colour alone for status.
- **Images:** follow the kit's [imagery rules](https://github.com/Pick-Your-AI/pick-your-ai-brand-kit/blob/main/imagery.md) and record provenance for every generated image.
- **Changes:** a new colour, font or logo variant starts as a Decision issue in the brand kit repository, not as a local edit. The `brand-check` CI job reports drift.

## Decisions and escalation

For unresolved decisions, follow [CONTRIBUTING.md#routing-decisions](CONTRIBUTING.md#routing-decisions)
and the [canonical escalation guide](https://github.com/Pick-Your-AI/.github/blob/main/docs/governance/ESCALATION.md).
Refresh private routing evidence before choosing a recipient. Report unresolved
roles and failed or stale lookups explicitly; do not infer accepted ownership from
membership or access. Preserve the existing assignee, local gates and private-reporting
boundaries. The organization governance change (Pick-Your-AI/.github#23)
merged on 2026-10-30. Published policy alone does not establish a fresh private
snapshot, effective access, accepted operational ownership, active tooling or
an authorized recipient. No automatic routing, permission change or recurring
job is enabled by these instructions.
