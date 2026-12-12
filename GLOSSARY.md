# Leaderboard glossary

Each linked label opens the local definition or contract. The IDs distinguish concepts that share a label. For example, a contribution can qualify under a metric policy while the metric itself still awaits release.

**Draft for [#567](https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/567).** The four `term.meta.*` IDs come from the [shared dictionary](https://github.com/Pick-Your-AI/Knowledge-Base/blob/de48464bda7d75b4bb7936aa80469dc228ecf4cf/dictionary/terms.json). All other IDs here are proposals, including names from the [cross-repository comparison](https://github.com/Pick-Your-AI/Knowledge-Base/issues/5#issuecomment-7499929334). Each term maps to one [upper class](https://github.com/Pick-Your-AI/Knowledge-Base/blob/de48464bda7d75b4bb7936aa80469dc228ecf4cf/dictionary/upper.json). These mappings await review.

## Reading a result

Suppose Alex opens a pull request on Monday, Sam merges it on Wednesday and the collector sees the merge on Thursday. The [metric registry](packages/metrics/src/v1/registry.json) credits Alex for the merged PR and Sam for merge stewardship. Both measures use Wednesday’s merge time. Thursday tells us when the collector learned about it.

A board with 14 accepted contributions and 3 pending still has 14 accepted contributions. [Pending counts](docs/pending-metric-counts.md) never change the accepted total or rank. A missing count stays unknown.

## Find a term

- [People, accounts and roles](#people-accounts-and-roles)
- [Artifacts and observations](#artifacts-and-observations)
- [Contribution, recognition and participation](#contribution-recognition-and-participation)
- [Metrics and coverage](#metrics-and-coverage)
- [Scope, ranking and change size](#scope-ranking-and-change-size)
- [Collection and publication](#collection-and-publication)
- [Delivery and governance](#delivery-and-governance)

## People, accounts and roles

| Term | Meaning | ID | Upper class |
| --- | --- | --- | --- |
| [Actor](packages/contracts/src/v1/schemas.ts#L40) | A party named in an event. A resolved actor requires a stable GitHub node or database ID. A login alone cannot establish identity. | `term.leaderboard.actor` | `upper.Agent` |
| [Actor kind](packages/contracts/src/v1/schemas.ts#L8) | Account or system category, such as user, bot, service account or GitHub App. The kind describes who acted. | `term.leaderboard.actor_kind` | `upper.Classification` |
| [Execution mode](packages/contracts/src/v1/schemas.ts#L37) | Evidence of automation on the actor record. The contract permits `automated` and `unknown`. A user account can run automation. | `term.leaderboard.execution_mode` | `upper.Status` |
| [Actor identity state](packages/contracts/src/v1/schemas.ts#L38) | Resolution status of the actor record. A deleted, suspended or unavailable account has a distinct state from an unresolved one. | `term.leaderboard.actor_identity_state` | `upper.Status` |
| [Service account classification](packages/contracts/src/v1/schemas.ts#L18) | Private evidence connecting an account to a service identity. The classification requires an independent reviewer. | `term.leaderboard.service_account_classification` | `upper.Evidence` |
| [Contributor](docs/contributor-directory-runtime.md) | An actor with attributable public evidence in the selected directory scope. An assignment or mention alone gives no credit. | `term.leaderboard.contributor` | `upper.Agent` |
| [Contribution role](packages/contracts/src/v1/schemas.ts#L103) | The part an actor played in one event, such as author, reviewer or merger. An actor can hold different roles on the same artifact. | `term.role.contribution` | `upper.Role` |
| [Attribution](packages/contracts/src/v1/schemas.ts#L143) | Link between a role and a possible actor, with a resolution method, certainty state and references to evidence events. | `term.leaderboard.attribution` | `upper.Evidence` |
| [Identity correction](packages/contracts/src/v1/schemas.ts#L176) | An alias, merge or split of actor identities. Acceptance requires evidence, a reviewer and a review time. | `term.identity.resolution` | `upper.Activity` |
| [Correction proposal](packages/contracts/src/identity-corrections.ts#L82) | A proposed identity change with the affected identities and evidence. The proposal and the review decision have separate records. | `term.leaderboard.identity_proposal` | `upper.Document` |
| [Correction decision](packages/contracts/src/identity-corrections.ts#L202) | The review record bound to a specific identity proposal. | `term.leaderboard.identity_decision` | `upper.Document` |

## Artifacts and observations

| Term | Meaning | ID | Upper class |
| --- | --- | --- | --- |
| [GitHub artifact](packages/contracts/src/v1/schemas.ts#L75) | The GitHub object an event concerns. Public artifacts require a stable source ID and a public URL. | `term.leaderboard.artifact` | `upper.Artifact` |
| [Artifact kind](packages/contracts/src/v1/schemas.ts#L62) | The type of GitHub object, such as repository, issue, pull request, commit or Project. | `term.leaderboard.artifact_kind` | `upper.Classification` |
| [Artifact visibility](packages/contracts/src/v1/schemas.ts#L73) | Whether the artifact is public, private, deleted, unavailable or of unknown visibility. | `term.leaderboard.artifact_visibility` | `upper.Status` |
| [Artifact lineage](packages/contracts/src/v1/schemas.ts#L210) | Evidence relating artifacts, for example a squash or cherry-pick of a change. | `term.leaderboard.artifact_lineage` | `upper.Evidence` |
| [Source event](packages/contracts/src/v1/schemas.ts#L124) | A record of an observed action with its actor, role, subject, source adapter and underlying observation IDs. | `term.evidence.observation` | `upper.Evidence` |
| [Source adapter](packages/contracts/src/v1/schemas.ts#L115) | The channel that supplied the observation, such as GitHub REST, GraphQL, a webhook or a reviewed receipt. | `term.evidence.source_adapter` | `upper.Classification` |
| [Source revision](packages/contracts/src/v1/schemas.ts#L135) | An optional string identifying the source version observed for an event. A later board publication has its own revision. | `term.evidence.source_revision` | `upper.Identifier` |
| [Occurrence time](packages/contracts/src/v1/schemas.ts#L133) | When the action happened at the source. Keep this timestamp null if unknown, even when the observation time is known. | `term.time.occurred_at` | `upper.Scope` |
| [Observation time](packages/contracts/src/v1/schemas.ts#L134) | When the collector saw the event. Every source event requires this timestamp. | `term.time.observed_at` | `upper.Scope` |
| [Acceptance time](packages/contracts/src/v1/evidence-metadata.ts#L101) | When a recognition fact received independent acceptance. Public evidence permits a non-null timestamp only for an accepted `recognition_accepted` action. | `term.time.accepted_at` | `upper.Scope` |
| [Deduplication key](packages/contracts/src/v1/schemas.ts#L136) | Optional key for comparing observations of a possible shared event. The deduplication state records the outcome. | `term.leaderboard.dedupe_key` | `upper.Identifier` |
| [Deduplication state](packages/contracts/src/v1/schemas.ts#L122) | The result of checking whether an event is unique, duplicate, ambiguous or unknown. | `term.leaderboard.deduplication_state` | `upper.Status` |
| [Public evidence action](packages/contracts/src/v1/evidence-metadata.ts#L6) | The credited action shown with evidence, such as `pull_request_merged` or `review_submitted`. | `term.leaderboard.evidence_action` | `upper.Classification` |
| [Public evidence metadata](packages/contracts/src/v1/evidence-metadata.ts#L82) | The public account of a credited action, its timestamps, activity state and available history. | `term.leaderboard.evidence_metadata` | `upper.Evidence` |
| [Public evidence history](packages/contracts/src/v1/evidence-metadata.ts#L77) | A bounded list of source revisions or corrections. Version 1 offers partial history or no supplied history. Neither certifies completeness. | `term.leaderboard.evidence_history` | `upper.Evidence` |
| [Evidence receipt](docs/metric-engine.md) | A record supporting review or acceptance. Qualified or reviewed facts require an independent accepting actor and a known acceptance time. | `term.evidence.receipt` | `upper.Evidence` |
| [Relationship pair](packages/contracts/src/relationship-pair.ts#L25) | A reference or closing relationship event with two issue or pull request endpoints and an action such as connect or disconnect. | `term.leaderboard.relationship_pair` | `upper.Evidence` |

## Contribution, recognition and participation

| Term | Meaning | ID | Upper class |
| --- | --- | --- | --- |
| [Contribution](packages/contracts/src/v1/schemas.ts#L273) | A record tied to a canonical event, with roles, qualification and metric IDs. Its actor and artifact IDs can be null. | `term.leaderboard.contribution` | `upper.Document` |
| [Qualification](packages/contracts/src/v1/schemas.ts#L272) | Eligibility of an individual contribution under a policy. It can be eligible, ineligible, pending, unavailable or unknown. | `term.leaderboard.qualification` | `upper.Status` |
| [Activity state](packages/contracts/src/v1/evidence-metadata.ts#L100) | The observed, pending, accepted or unknown state of a public evidence action. | `term.leaderboard.activity_state` | `upper.Status` |
| [Reason codes](packages/contracts/src/v1/schemas.ts#L283) | Machine-readable strings that explain why a contribution received its qualification. | `term.leaderboard.reason_codes` | `upper.Classification` |
| [Recognition layer](planning/concept.json#L37) | A distinction between observed activity, accepted outcomes, reviewed recognition and editorial selection. Each answers a different question. | `term.leaderboard.recognition_layer` | `upper.Classification` |
| [Pending count](docs/pending-metric-counts.md) | Number of distinct pending policy units. It stays separate from the primary result and rank. An unknown count stays null. | `term.leaderboard.pending_count` | `upper.Measurement` |
| [Achievement milestone](packages/contracts/src/v1/achievements.ts#L6) | Earliest available accepted evidence in the selected snapshot and scope. Earlier work may exist outside that selection. | `term.leaderboard.achievement_milestone` | `upper.Evidence` |
| [Co-contribution](packages/contracts/src/v1/achievements.ts#L8) | Accepted work by two actors on the same public artifact within the selected snapshot and scope. | `term.leaderboard.co_contribution` | `upper.Evidence` |
| [Active weeks](packages/contracts/src/v1/participation.ts#L26) | Count of weeks with qualifying activity for a metric in the selection. A null count preserves uncertainty. | `term.leaderboard.active_weeks` | `upper.Measurement` |
| [Participation denominator](packages/contracts/src/v1/participation.ts#L9) | Number of UTC calendar weeks intersecting the bounded date range. All-time participation has no denominator. | `term.leaderboard.participation_denominator` | `upper.Measurement` |
| [Participation history gap](packages/contracts/src/v1/participation-history.ts#L66) | The reason a history result cannot be established, such as incomplete history or missing policy evidence. | `term.leaderboard.participation_gap` | `upper.Classification` |
| [Accepted feedback thread](packages/contracts/src/discussion-feedback.ts#L71) | A discussion thread bound to an actor and target fact, with its source metric, revision and observation time. | `term.leaderboard.feedback_thread` | `upper.Evidence` |
| [Cross-workstream help](packages/contracts/src/workstream-help.ts#L9) | Explicitly reviewed help between two named workstreams backed by an accepted authored merge in the selection. | `term.leaderboard.workstream_help` | `upper.Evidence` |
| [Maintenance kind](packages/contracts/src/maintenance-reasons.ts#L4) | The maintenance classification for an accepted bug fix, build fix or dependency maintenance. | `term.leaderboard.maintenance_kind` | `upper.Classification` |

## Metrics and coverage

| Term | Meaning | ID | Upper class |
| --- | --- | --- | --- |
| [Metric definition](packages/contracts/src/v1/schemas.ts#L350) | The rule for one measure, including its unit, source, attribution, counting method and event clock. | `term.leaderboard.metric_definition` | `upper.Measurement` |
| [Metric registry](packages/metrics/src/v1/registry.json#L1) | The versioned collection of metric definitions, user interface metadata and grouping policies. Inclusion alone cannot enable a metric. | `term.leaderboard.metric_registry` | `upper.Document` |
| [Metric policy](docs/metric-engine.md) | The versioned choices that govern aggregation, evidence, roles, time basis and ranking for one measure. | `term.leaderboard.metric_policy` | `upper.Rule` |
| [Metric family](planning/concept.json#L178) | A grouping of measures such as delivery or triage. The registry assigns each metric a family. | `term.leaderboard.metric_family` | `upper.Classification` |
| [Metric unit](packages/contracts/src/v1/schemas.ts#L364) | The quantity a result counts or measures. For example, `pr_merged` counts PR objects. The definition stores a text label. | `term.leaderboard.metric_unit` | `upper.Measurement` |
| [Event clock](packages/contracts/src/v1/schemas.ts#L358) | The metric's rule for choosing the timestamp that places work in a window. The clock for merged PRs is `merged_at`. | `term.leaderboard.event_clock` | `upper.Rule` |
| [Display policy](packages/metrics/src/v1/registry.json#L34) | Whether a definition calls for a leaderboard or contextual display. A context value provides information without a personal rank. | `term.leaderboard.display_policy` | `upper.Rule` |
| [Release eligibility](packages/metrics/src/v1/registry.json#L35) | The metric's release category, such as conditional or descriptive-only. It describes the measure as a whole. | `term.leaderboard.release_eligibility` | `upper.Classification` |
| [Coverage class](packages/contracts/src/v1/schemas.ts#L359) | The type of source coverage a definition expects. The actual gaps for a selected window live in the coverage record. | `term.leaderboard.coverage_class` | `upper.Classification` |
| [Coverage record](packages/contracts/src/v1/schemas.ts#L232) | The source, scope, time bounds, watermark and known gaps for a read. Missing pages, permissions or source errors preclude complete coverage. | `term.leaderboard.coverage` | `upper.Evidence` |
| [Source completeness](packages/contracts/src/v1/schemas.ts#L231) | The coverage state for a source and scope. The four values are complete, partial, unknown and unavailable. | `term.coverage.source_completeness` | `upper.Status` |
| [Metric result](packages/contracts/src/v1/schemas.ts#L288) | The state and coverage for a metric ID, with a numeric value only when measured, zero or partial. | `term.leaderboard.metric_result` | `upper.Measurement` |
| [Metric value state](packages/contracts/src/v1/schemas.ts#L287) | A result can be measured, zero, partial, unsupported, unknown or unavailable. This state belongs to the result, separately from source completeness. | `term.leaderboard.metric_value_state` | `upper.Status` |
| [Unknown](packages/contracts/src/v1/schemas.ts#L287) | The value has yet to be established. An unknown metric result carries no number. | `term.status.unknown` | `upper.Status` |
| [Zero result](packages/contracts/src/v1/schemas.ts#L298) | The `zero` result state carries the number 0 and requires complete coverage with explicit scope and time bounds. | `term.leaderboard.zero_result` | `upper.Status` |
| [Workstream](planning/concept.json#L57) | A scope lens for a program workstream or a mapped T0–T6 tier. It can group work from several repositories. | `term.leaderboard.workstream` | `upper.Scope` |
| [PRs merged](packages/metrics/src/v1/registry.json#L85) | Number of merged PRs credited to the author within the merge window. Each merged PR contributes one unit. | `term.leaderboard.pr_merged` | `upper.Measurement` |
| [Merge stewardship](packages/metrics/src/v1/registry.json#L203) | Number of PR merges credited to the actor identified by `merged_by`. The merger and author can differ. | `term.leaderboard.maintainer_merges` | `upper.Measurement` |
| [Reproduced measurements](packages/metrics/src/v1/registry.json#L2637) | Number of accepted distinct real experiment runs. The measured benchmark values themselves stay with the research evidence. | `term.leaderboard.reproduced_measurements` | `upper.Measurement` |

## Scope, ranking and change size

| Term | Meaning | ID | Upper class |
| --- | --- | --- | --- |
| [Public contribution role](packages/contracts/src/public-scope.ts#L5) | A role used to select results. The public role list excludes the unknown role. | `term.leaderboard.public_role` | `upper.Scope` |
| [Public scope](packages/contracts/src/public-scope.ts#L10) | The exact selection of organization, repository, workstream and dates, with versioned filters for Projects, roles and merge target. | `term.leaderboard.public_scope` | `upper.Scope` |
| [Actor filter](packages/contracts/src/actor-filter.ts#L8) | A selection of user accounts, automation or all actors. The user and automation selections can overlap. | `term.leaderboard.actor_filter` | `upper.Scope` |
| [Public window period](packages/contracts/src/public-windows.ts#L4) | A named selection of 7, 30 or 90 days, month, quarter, year or all time. | `term.leaderboard.window_period` | `upper.Scope` |
| [Half-open window](docs/PRODUCT.md) | A UTC interval that includes its start and excludes its end. An event at the end belongs outside the window. | `term.leaderboard.time_window` | `upper.Scope` |
| [Project membership context](packages/contracts/src/public-project-context.ts#L17) | The Project IDs associated with a contribution, evaluated at the event or at the current read. Unknown membership stays explicit. | `term.leaderboard.project_context` | `upper.Scope` |
| [PR merge target](packages/contracts/src/public-scope.ts#L20) | The exact branch name at merge time. A later change to the PR base does not alter that historical selection. | `term.leaderboard.merge_target` | `upper.Scope` |
| [PR decision history](packages/contracts/src/pull-request-decision-history.ts#L79) | The pull request and its state transitions within a particular scan, used to reconstruct closing, reopening and merging decisions. | `term.leaderboard.decision_history` | `upper.Evidence` |
| [Leaderboard snapshot](packages/contracts/src/v1/schemas.ts#L327) | A revisioned set of results and coverage with a generation time, metric definition version and computation version. | `term.leaderboard.snapshot` | `upper.Document` |
| [Dense rank](docs/PRODUCT.md) | Ties share a rank. The next distinct value receives the next integer, as in 1, 2, 2, 3. | `term.leaderboard.dense_rank` | `upper.Rule` |
| [Ranking presentation](packages/contracts/src/ranking-presentation.ts#L39) | The board's display state of `ranked`, `small_cohort` or `not_ranked`. The current display policy requires five comparable contributors for ranking. | `term.leaderboard.ranking_presentation` | `upper.Status` |
| [Comparable cohort](apps/service/src/ranking-presentation.ts#L8) | The count of contributors with numeric values for a rank-enabled metric after filtering and before pagination. | `term.leaderboard.comparable_cohort` | `upper.Measurement` |
| [Rank movement](docs/metric-engine.md) | Change in rank between comparable selections. Incompatible policies or gaps in coverage make movement unavailable. | `term.leaderboard.rank_movement` | `upper.Measurement` |
| [Physical context](packages/contracts/src/physical-context.ts#L53) | Raw, eligible and formatting-only counts of files, additions and deletions for a change. These quantities measure volume. | `term.leaderboard.physical_context` | `upper.Measurement` |
| [Physical file class](packages/contracts/src/physical-context.ts#L6) | File grouping used to explain the totals, such as source, tests, docs, generated or vendor. | `term.leaderboard.file_class` | `upper.Classification` |
| [Physical context gap](packages/contracts/src/physical-presentation.ts#L37) | A reason the selected change-size details cannot be established. | `term.leaderboard.physical_gap` | `upper.Classification` |

## Collection and publication

| Term | Meaning | ID | Upper class |
| --- | --- | --- | --- |
| [Synthetic record](infra/db/migrations/001_initial_schema.up.sql#L5) | The `is_synthetic` flag marks fixture data. Such a record can demonstrate behavior but cannot support a real contributor's result. | `term.data.synthetic` | `upper.Status` |
| [Repository record](infra/db/migrations/001_initial_schema.up.sql#L1) | A row in the initial `projects` table with a name and repository URL. A GitHub Project is a different object. | `term.leaderboard.repository` | `upper.Document` |
| [Inbox delivery](packages/ingestion/sql/001_ingestion.up.sql#L3) | A stored webhook envelope keyed by delivery ID with a receipt time and queue state. | `term.leaderboard.inbox_delivery` | `upper.Document` |
| [Delivery attempt](packages/ingestion/sql/001_ingestion.up.sql#L18) | One attempt to process an inbox delivery, identified by a lease and attempt number. The outcome records what happened on that attempt. | `term.leaderboard.delivery_attempt` | `upper.Activity` |
| [Replay receipt](packages/ingestion/sql/001_ingestion.up.sql#L28) | A dated record of replaying a delivery, including the preceding attempt count and reason. | `term.leaderboard.replay_receipt` | `upper.Evidence` |
| [Stored observation](packages/ingestion/sql/001_ingestion.up.sql#L36) | A normalized observation keyed by event and linked to one inbox delivery, with its normalization version. | `term.leaderboard.stored_observation` | `upper.Document` |
| [Outbox entry](packages/ingestion/sql/001_ingestion.up.sql#L44) | A dispatch record linked by event key to a stored observation. | `term.leaderboard.outbox_entry` | `upper.Document` |
| [Repository access](packages/ingestion/sql/003_collection.up.sql#L10) | The collection state of a repository, one of public, unavailable, excluded or onboarding. This describes collection independently of contributor permissions. | `term.leaderboard.repository_access` | `upper.Status` |
| [Collection run](packages/ingestion/sql/003_collection.up.sql#L25) | A backfill, reconciliation or audit pass. Its mode describes the job and its state tracks progress or failure. | `term.leaderboard.collection_run` | `upper.Activity` |
| [Enrichment job](packages/ingestion/sql/003_collection.up.sql#L74) | A queued classification task whose lifecycle can end in classified, excluded or failed. | `term.leaderboard.enrichment_job` | `upper.Activity` |
| [Object suppression](packages/ingestion/sql/003_collection.up.sql#L3) | A recorded decision to suppress an object because it was deleted or is unavailable. | `term.leaderboard.suppression` | `upper.Rule` |
| [Snapshot head](packages/ingestion/sql/002_snapshots.up.sql#L17) | The current pointer from a scope key to a published snapshot ID and revision. | `term.leaderboard.snapshot_head` | `upper.Document` |
| [Snapshot notice](packages/ingestion/sql/002_snapshots.up.sql#L25) | A publication record keyed by scope and revision, allowing readers to detect a change. | `term.leaderboard.snapshot_notice` | `upper.Document` |
| [Repository retirement](packages/ingestion/sql/005_collection_retirement.up.sql#L3) | A tracked operation to retire collected state for one repository. | `term.leaderboard.retirement` | `upper.Activity` |
| [Erasure batch](packages/ingestion/sql/005_collection_retirement.up.sql#L72) | A batch of erasure work tracked separately from repository retirement. | `term.leaderboard.erasure_batch` | `upper.Activity` |
| [Payload expiry](packages/ingestion/sql/006_delivery_payload_expiry.up.sql#L3) | An operation tracking expiry of stored webhook payloads. | `term.leaderboard.payload_expiry` | `upper.Activity` |

## Delivery and governance

| Term | Meaning | ID | Upper class |
| --- | --- | --- | --- |
| [Program](docs/DELIVERY_PLAN.md) | The top-level delivery effort containing the leaderboard epics. | `term.work.program` | `upper.WorkItem` |
| [Epic](docs/DELIVERY_PLAN.md) | A Feature issue grouping related work packages under the program. | `term.work.epic` | `upper.WorkItem` |
| [Work package](docs/DELIVERY_PLAN.md) | An independently reviewable Task issue within an epic, with its own acceptance criteria. | `term.work.work_package` | `upper.WorkItem` |
| [Checklist task](docs/DELIVERY_PLAN.md) | A step tracked inside a work package. Separate issues are reserved for independently reviewable or owned deliverables. | `term.work.checklist_task` | `upper.WorkItem` |
| [Glossary](GLOSSARY.md) | A human-readable mapping from labels to concept IDs and definitions. Proposed concepts can appear here before review. | `term.meta.glossary` | `upper.Document` |
| [Roadmap](docs/DELIVERY_PLAN.md) | A versioned delivery plan that groups work packages under epics. GitHub tracks current progress. | `term.meta.roadmap` | `upper.Document` |
| [Contributor instructions](AGENTS.md) | The repository's root instructions for automated contributions, including evidence boundaries and validation requirements. | `term.meta.agents_md` | `upper.Document` |
| [Review ownership](.github/CODEOWNERS#L1) | A path-to-reviewer mapping. Repository rules determine required approvals, and the mapping itself grants no access. | `term.meta.codeowners` | `upper.Rule` |
