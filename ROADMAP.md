# Pick Your AI contributor leaderboard roadmap

This roadmap summarizes the repository's local delivery phases and workstreams from the structured planning baseline ([planning/project-backlog.json](planning/project-backlog.json)). Together with [INDEX.md](INDEX.md) and [GLOSSARY.md](GLOSSARY.md), it completes the three-file `local_docs:` vocabulary foundation referenced by [issue #569](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/569) and the organization-wide roadmap consolidation in [Pick-Your-AI/Knowledge-Base#10](https://github.com/Pick-Your-AI/Knowledge-Base/issues/10).

> [!NOTE]
> Live status, Assignees, priorities, and dependencies reside in [GitHub Project 6](https://github.com/orgs/Pick-Your-AI/projects/6) and the native GitHub issue hierarchy ([program issue #1](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/1)). This repository does not invent target dates, estimates, or owners in local files; merged synthetic implementation or documentation does not establish live source authorization or public release acceptance.

## Baseline scope

- **Program:** Pick Your AI contributor leaderboard and contribution showcase ([`LB`](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/1))
- **Plan counts:** **1** program, **20** epics (`LB-01`–`LB-20`), **112** work packages, **474** checklist tasks, and **227** dependency edges
- **Companion docs:** [Product scope](docs/PRODUCT.md) · [Delivery plan](docs/DELIVERY_PLAN.md) · [Release and operations plan](docs/OPERATIONS_PLAN.md) · [Metric catalog](docs/METRICS.md) · [Vocabulary index](INDEX.md) · [Glossary](GLOSSARY.md) · [Contributing](CONTRIBUTING.md) · [Agent instructions](AGENTS.md)

## Planning phases

Work packages in [planning/project-backlog.json](planning/project-backlog.json) are organized across seven Project phases (`20` epics, `112` work packages, `474` tasks):

| Phase | Epics | Epic count | Packages | Tasks | Scope focus |
| --- | --- | ---: | ---: | ---: | --- |
| Discovery | `LB-01` | 1 | 6 | 24 | Define charter, audiences, non-goals, contribution boundaries, and governance decisions. |
| Foundation | `LB-02`, `LB-03`, `LB-04`, `LB-05`, `LB-06`, `LB-18` | 6 | 35 | 142 | Establish repo/Project controls, canonical metric schemas, narrowly scoped GitHub App capabilities, durable ingestion/backfill ledgers, and security/privacy safeguards. |
| Design and prototype | `LB-13` | 1 | 5 | 23 | Define the information architecture, accessible UI system, and labeled synthetic design prototype. |
| Public-data alpha | `LB-07`, `LB-08`, `LB-09`, `LB-11`, `LB-12` | 5 | 29 | 125 | Implement activity/stewardship/quality recognition pipelines, fair ranking/filters, and versioned read API snapshots. |
| Public beta | `LB-10`, `LB-14`, `LB-15`, `LB-16`, `LB-17` | 5 | 25 | 111 | Add community/editorial evidence, public boards, contributor portfolios, live display modes, and contributor controls. |
| Continuous validation | `LB-19` | 1 | 6 | 25 | Execute automated integration, accessibility, performance, and cross-repository verification. |
| Operations and launch | `LB-20` | 1 | 6 | 24 | Complete hosting, observability, backup/recovery drills, and controlled release operations. |

## Release gates

The [release and operations plan](docs/OPERATIONS_PLAN.md) defines evidence-bound release phases rather than calendar deadlines:

1. **Concept and Project publication** — approved product scope, issue hierarchy, preserved existing boundaries, and recorded open decisions.
2. **Synthetic design prototype** — accessible public and contributor journeys verified across healthy, empty, partial, unavailable, privacy, and recovery states using labeled synthetic data.
3. **Public-data shadow collection** — approved immutable source IDs, read-only capability probes, durable replay/deduplication, and coverage reconciliation with public rankings disabled.
4. **Public beta** — accepted public journeys, attribution/change-size/triage audits, working correction controls, disclosed coverage limits, and accepted operational ownership.
5. **Production launch** — prelaunch staging acceptance, explicit release authority, deployed revision readback, fresh source progress, and verified accessibility, privacy, and recovery receipts.
6. **Full project acceptance** — every in-scope work package accepted or explicitly descoped through a reviewed owner decision with reason, the enabled-capability manifest reconciled with complete scope and conditional-module acceptance, and the operations handoff accepted.

## Workstreams (`LB-01`–`LB-20`)

| ID | Workstream / Epic | Phase | Packages | Tasks | Outcome |
| --- | --- | --- | ---: | ---: | --- |
| [LB-01](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/2) | Product charter and contribution governance | Discovery | 6 | 24 | Agree recognition purpose, scope and accountable decisions. |
| [LB-02](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/3) | Repository, delivery Project and engineering foundation | Foundation | 7 | 28 | Create maintainable delivery boundaries and native issue hierarchy. |
| [LB-03](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/4) | Metric contracts, identity and scope | Foundation | 6 | 25 | Canonical definitions preserve who did what and what is known. |
| [LB-04](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/5) | GitHub App and source capability verification | Foundation | 5 | 20 | Use narrowly scoped access with measured API capabilities. |
| [LB-05](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/6) | Reliable live ingestion and event ledger | Foundation | 6 | 24 | A durable event path supports truthful live updates. |
| [LB-06](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/7) | Historical backfill, reconciliation and coverage | Foundation | 6 | 24 | History is useful without claiming impossible completeness. |
| [LB-07](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/8) | Code, pull request and review recognition | Public-data alpha | 6 | 24 | Code delivery and collaborative review receive accurate distinct credit. |
| [LB-08](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/9) | Issue, triage and project stewardship recognition | Public-data alpha | 6 | 31 | Issue curation and coordination become visible with actor-backed evidence. |
| [LB-09](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/10) | Research, documentation and quality contributions | Public-data alpha | 6 | 24 | Non-runtime work has first-class, evidence-based recognition. |
| [LB-10](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/11) | Community evidence and editorial recognition | Public beta | 5 | 20 | Contributions outside API-visible code can be recognized without fabricated metrics. |
| [LB-11](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/12) | Ranking, filters and fair comparison engine | Public-data alpha | 6 | 25 | Every board is transparent and comparable within its evidence scope. |
| [LB-12](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/13) | Read API, snapshots and integration contracts | Public-data alpha | 5 | 21 | Public clients receive safe stable data with proof. |
| [LB-13](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/14) | Information architecture and visual system | Design and prototype | 5 | 23 | An original coherent interface makes many contribution types discoverable. |
| [LB-14](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/15) | Public boards, organization overview and evidence | Public beta | 6 | 30 | Visitors can explore live contribution work confidently. |
| [LB-15](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/16) | Contributor portfolios and sharing | Public beta | 5 | 21 | Every contributor can show a verifiable body of work. |
| [LB-16](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/17) | Live activity and public display modes | Public beta | 4 | 19 | Live recognition remains accurate, calm and accessible. |
| [LB-17](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/18) | Administration, moderation and contributor controls | Public beta | 5 | 21 | Operators and contributors can correct the system with an audit trail. |
| [LB-18](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/19) | Security, privacy and operational safeguards | Foundation | 5 | 21 | Public recognition does not expose secrets or private work. |
| [LB-19](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/20) | Verification, accessibility and performance | Continuous validation | 6 | 25 | Evidence validates the complete product, not only isolated components. |
| [LB-20](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/21) | Hosting, observability and release operations | Operations and launch | 6 | 24 | The service can launch, recover and remain trustworthy. |

## Knowledge Base consolidation

- **Local documentation set (`local_docs:`):** [INDEX.md](INDEX.md), [GLOSSARY.md](GLOSSARY.md), and `ROADMAP.md` (`docs/DELIVERY_PLAN.md` and `docs/OPERATIONS_PLAN.md` retain full package-level tasks and release targets).
- **Vocabulary hand-back:** Consolidating `vocab/pick-your-ai-leaderboard.yaml`, freezing selected `term.*` IDs, and recording final maintainer hand-back in `Pick-Your-AI/Knowledge-Base` remain tracked separately in [issue #569](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/569) and sibling vocabulary issues (`#566`–`#570`).
