# Leaderboard vocabulary source index

Use this index to find the file that defines a term. Search by the exact field, symbol or metric ID in the linked file. The [product scope](docs/PRODUCT.md) distinguishes observed activity, accepted outcomes, reviewed recognition and editorial selection.

For example, **who gets credit for a merged pull request?** Look up `pr_merged` in the [metric registry](packages/metrics/src/v1/registry.json). It counts PR objects for the author using `merged_at`. The person who performed the merge has a separate metric, `maintainer_merges`. The [GitHub normalizer](packages/github/src/normalizers.ts) assigns these two roles from the PR author and `merged_by` fields.

## Identity, activity and evidence

| Look up | Source and meaning |
| --- | --- |
| Actor, account kind, execution mode | [Core schemas](packages/contracts/src/v1/schemas.ts) define `actorSchema` and `serviceAccountClassificationSchema`. A resolved actor needs a stable GitHub ID. [Actor filters](packages/contracts/src/actor-filter.ts) allow a user account to match the automation filter when its execution mode is automated. |
| Artifact, visibility, lineage | [Core schemas](packages/contracts/src/v1/schemas.ts) define `artifactSchema` and `artifactLineageSchema`. [Artifact identity](packages/contracts/src/artifact-identity.ts) defines public artifact IDs. |
| Source event, observation, deduplication | [SourceEvent](packages/contracts/src/v1/schemas.ts) separates nullable `occurredAt` from required `observedAt`. [Source time](packages/contracts/src/v1/source-time.ts) compares fractional seconds. [Canonicalization](packages/metrics/src/v1/index.ts) groups observations and handles ambiguous identities. |
| Role, attribution, qualification | [Contribution and Attribution](packages/contracts/src/v1/schemas.ts) define roles, actor bindings, eligibility and reason codes. [Identity corrections](packages/contracts/src/identity-corrections.ts) define verified proposals and decisions. |
| Credited actions, revisions, corrections | [Public evidence metadata](packages/contracts/src/v1/evidence-metadata.ts) enumerates public actions such as `pull_request_merged`. In the [core schemas](packages/contracts/src/v1/schemas.ts), `reviewed_receipt` identifies a source adapter or attribution method. Neither field establishes manual authorship. |
| Contributor, milestone, shared work | [Directory inclusion](docs/contributor-directory-runtime.md) explains who appears. The [achievement contract](packages/contracts/src/v1/achievements.ts) limits the earliest accepted evidence and co-contributions to the selected snapshot and scope. |
| Participation and history | [Participation](packages/contracts/src/v1/participation.ts) defines active weeks and the week denominator. [Participation history](packages/contracts/src/v1/participation-history.ts) defines unknown reasons and response limits. |
| Reviewed feedback, help, relationships | [Discussion feedback](packages/contracts/src/discussion-feedback.ts), [workstream help](packages/contracts/src/workstream-help.ts) and [relationship pairs](packages/contracts/src/relationship-pair.ts) define distinct evidence units. |

## Metrics and public boards

| Look up | Source and meaning |
| --- | --- |
| Metric ID, family, unit, clock, counting rule | [Planning definitions](planning/metrics-and-ingestion.json) feed the [metric catalog](docs/METRICS.md). The [versioned registry](packages/metrics/src/v1/registry.json) holds runtime definitions, display policies and release eligibility. [Registry loading](packages/metrics/src/v1/index.ts) validates them against `metricRegistrySchema`. |
| Coverage, result, pending count, snapshot | [Core schemas](packages/contracts/src/v1/schemas.ts) define `coverageSchema`, `metricResultSchema`, `pendingCountSchema` and `snapshotSchema`. The `zero` state requires complete coverage, an explicit scope and both window bounds. [Pending counts](docs/pending-metric-counts.md) explain how pending work stays separate from accepted totals. |
| Scope, role, merge target, period | [Public scope](packages/contracts/src/public-scope.ts) defines the filter combinations and versions. [Merge target](packages/contracts/src/pull-request-merge-target.ts) identifies the branch at merge. The [public window contract](packages/contracts/src/public-windows.ts) lists named periods. [Window rules](docs/public-date-windows.md) explain inclusive starts and exclusive ends. |
| Ranked, small cohort, unranked | [Ranking policy](packages/contracts/src/ranking-presentation.ts) defines the display threshold and states. The [read service](apps/service/src/ranking-presentation.ts) counts comparable contributors before pagination. The [board table](apps/web/src/remote/BoardTable.tsx) renders the rows. |
| Change size, file class, maintenance | [Physical context](packages/contracts/src/physical-context.ts) separates raw and eligible totals. [Physical presentation](packages/contracts/src/physical-presentation.ts) defines limits and unknown reasons. [Maintenance reasons](packages/contracts/src/maintenance-reasons.ts) classify maintenance work. |
| Category and metric selection | [UI metadata](packages/metrics/src/ui.ts) reads the registry's `ui_metadata`. [Category navigation](apps/web/src/remote/MetricCategoryNavigation.tsx) uses it for discovery. The [UI concept](planning/ui/ui-concept.json) records the design. |

## Storage and collection

Read the [ingestion migrations](packages/ingestion/sql/) in order. Later migrations extend earlier tables. The [ingestion guide](docs/INGESTION.md) describes the processing flow.

| Look up | Source and meaning |
| --- | --- |
| Projects, actors, synthetic observations | [Initial schema](infra/db/migrations/001_initial_schema.up.sql) defines `projects`, `actors`, `source_observations` and their `is_synthetic` flags. |
| Delivery, attempt, replay, dispatch | [Ingestion](packages/ingestion/sql/001_ingestion.up.sql) defines the inbox, attempt history, replay receipts, observations and outbox. [Dispatch](packages/ingestion/sql/004_outbox_dispatch.up.sql) adds outbox states and attempts. [Replay results](packages/ingestion/sql/007_operator_replay_results.up.sql) record processing outcomes. |
| Snapshot head and notice | The [snapshot migration](packages/ingestion/sql/002_snapshots.up.sql) defines stored snapshots, current pointers and change notices. |
| Repository access, suppression, source fact, enrichment | [Collection](packages/ingestion/sql/003_collection.up.sql) defines collection modes, run states, pages, items and enrichment jobs. |
| Retirement, erasure, payload expiry | [Collection retirement](packages/ingestion/sql/005_collection_retirement.up.sql) records retirement and erasure batches. [Delivery expiry](packages/ingestion/sql/006_delivery_payload_expiry.up.sql) tracks raw payload expiry. [Publication scope capacity](packages/ingestion/sql/008_dispatch_publication_scope_capacity.up.sql) updates the completion check. |

## Product and delivery terms

- [Product positioning](planning/concept.json) defines `recognition_layers`, `primary_categories`, `ranking` and `scope_lenses`. The [architecture](docs/ARCHITECTURE.md) describes service boundaries.
- [Project backlog](planning/project-backlog.json) defines the program, epics, work packages and checklist tasks. [Metric coverage](planning/metric-backlog-coverage.json) and [UI coverage](planning/ui/ui-backlog-coverage.json) connect them to stable LB IDs.
- [Delivery plan](docs/DELIVERY_PLAN.md) explains readiness, dependencies and acceptance gates. Check the [GitHub Project](https://github.com/orgs/Pick-Your-AI/projects/6) for current owners and status.
