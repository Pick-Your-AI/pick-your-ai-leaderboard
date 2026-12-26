export type LabelerActorKind = "human" | "triage_jev_bot" | "other_automation" | "unknown";

export interface LabelerActorInput {
  login?: string | null;
  type?: string | null;
  serviceAccount?: boolean | null;
}

export interface LabelEventInput {
  label?: string | null;
  actor?: LabelerActorInput | null;
  occurredAt?: string | null;
}

export interface RepositoryItemInput {
  number: number;
  kind: "issue" | "pull_request";
  state: "open" | "closed";
  title: string;
  url: string;
  labels: readonly string[];
  owners?: readonly string[];
  areaLabelEvents?: readonly LabelEventInput[];
}

export interface RepositoryLabelSnapshotInput {
  repository: string;
  visibility: "public" | "private" | "internal" | string;
  snapshotAt: string;
  items: readonly RepositoryItemInput[];
}

export interface LabelerBreakdown {
  human: number;
  triageJevBot: number;
  otherAutomation: number;
  unknown: number;
}

export interface NeedsTriageItem {
  number: number;
  kind: "issue" | "pull_request";
  title: string;
  url: string;
  owners: string[];
}

export interface OpenItemsAreaCoverageResult {
  metricId: "open_items_area_coverage";
  rankingEligible: false;
  contributorCredit: false;
  repository: string;
  snapshotAt: string;
  openItems: number;
  openIssues: number;
  openPullRequests: number;
  coveredItems: number;
  coveredIssues: number;
  coveredPullRequests: number;
  coverageShare: number | null;
  labelerBreakdown: LabelerBreakdown;
  caveats: string[];
}

export interface OpenItemsNeedingTriageResult {
  metricId: "open_items_needing_triage";
  rankingEligible: false;
  contributorCredit: false;
  repository: string;
  snapshotAt: string;
  count: number;
  items: NeedsTriageItem[];
}

export interface RepositoryLabelCoverageOutput {
  open_items_area_coverage: OpenItemsAreaCoverageResult;
  open_items_needing_triage: OpenItemsNeedingTriageResult;
}

const FORBIDDEN_KEYS = new Set([
  "confidence",
  "confidencescore",
  "confidence_score",
  "modelscore",
  "model_score",
  "threshold",
]);

function assertNoForbiddenKeys(value: unknown, seen = new Set<unknown>()): void {
  if (value === null || typeof value !== "object") {
    return;
  }
  if (seen.has(value)) {
    return;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const entry of value) {
      assertNoForbiddenKeys(entry, seen);
    }
    return;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key.toLowerCase())) {
      throw new Error(`Forbidden model confidence/internal field in public snapshot: ${key}`);
    }
    assertNoForbiddenKeys(nested, seen);
  }
}

export function isAreaLabel(label: string | null | undefined): boolean {
  if (typeof label !== "string") {
    return false;
  }
  const trimmed = label.trim().toLowerCase();
  return trimmed.startsWith("area:") && trimmed.length > "area:".length;
}

export function hasAreaLabel(labels: readonly string[]): boolean {
  return labels.some(isAreaLabel);
}

export function classifyLabelerActor(actor: LabelerActorInput | null | undefined): LabelerActorKind {
  if (!actor || typeof actor.login !== "string" || actor.login.trim() === "") {
    return "unknown";
  }
  const login = actor.login.trim().toLowerCase();
  const actorType = typeof actor.type === "string" ? actor.type.trim().toLowerCase() : "";

  if (login === "pya-triage-jev[bot]") {
    return "triage_jev_bot";
  }
  if (actorType === "bot" || actorType === "github_app" || login.endsWith("[bot]") || actor.serviceAccount === true) {
    return "other_automation";
  }
  if (actorType === "user") {
    return "human";
  }
  return "unknown";
}

export function computeRepositoryLabelCoverage(snapshot: RepositoryLabelSnapshotInput): RepositoryLabelCoverageOutput {
  if (!snapshot || typeof snapshot !== "object") {
    throw new Error("Repository snapshot is required");
  }
  assertNoForbiddenKeys(snapshot);

  if (snapshot.visibility !== "public") {
    throw new Error(`Only public repositories are eligible; received visibility=${String(snapshot.visibility)}`);
  }
  if (typeof snapshot.repository !== "string" || snapshot.repository.trim() === "") {
    throw new Error("Repository name is required");
  }
  if (typeof snapshot.snapshotAt !== "string" || snapshot.snapshotAt.trim() === "") {
    throw new Error("Snapshot timestamp is required");
  }
  if (!Array.isArray(snapshot.items)) {
    throw new Error("Snapshot items array is required");
  }

  let openIssues = 0;
  let openPullRequests = 0;
  let coveredIssues = 0;
  let coveredPullRequests = 0;
  const labelerBreakdown: LabelerBreakdown = {
    human: 0,
    triageJevBot: 0,
    otherAutomation: 0,
    unknown: 0,
  };
  const needingTriage: NeedsTriageItem[] = [];

  for (const item of snapshot.items) {
    if (item.kind !== "issue" && item.kind !== "pull_request") {
      throw new Error(`Unsupported item kind: ${String(item.kind)}`);
    }
    if (item.state !== "open" && item.state !== "closed") {
      throw new Error(`Unsupported item state: ${String(item.state)}`);
    }
    if (item.state !== "open") {
      continue;
    }

    if (item.kind === "issue") {
      openIssues += 1;
    } else {
      openPullRequests += 1;
    }

    if (hasAreaLabel(item.labels)) {
      if (item.kind === "issue") {
        coveredIssues += 1;
      } else {
        coveredPullRequests += 1;
      }
      for (const ev of item.areaLabelEvents ?? []) {
        if (!isAreaLabel(ev.label)) {
          continue;
        }
        const kind = classifyLabelerActor(ev.actor);
        if (kind === "human") labelerBreakdown.human += 1;
        else if (kind === "triage_jev_bot") labelerBreakdown.triageJevBot += 1;
        else if (kind === "other_automation") labelerBreakdown.otherAutomation += 1;
        else labelerBreakdown.unknown += 1;
      }
    } else {
      needingTriage.push({
        number: item.number,
        kind: item.kind,
        title: item.title,
        url: item.url,
        owners: [...(item.owners ?? [])],
      });
    }
  }

  needingTriage.sort((a, b) => a.number - b.number);
  const openItems = openIssues + openPullRequests;
  const coveredItems = coveredIssues + coveredPullRequests;

  return {
    open_items_area_coverage: {
      metricId: "open_items_area_coverage",
      rankingEligible: false,
      contributorCredit: false,
      repository: snapshot.repository,
      snapshotAt: snapshot.snapshotAt,
      openItems,
      openIssues,
      openPullRequests,
      coveredItems,
      coveredIssues,
      coveredPullRequests,
      coverageShare: openItems === 0 ? null : coveredItems / openItems,
      labelerBreakdown,
      caveats: [
        "Repository triage coverage only; never contributor credit or ranking.",
        "A user-account actor is not evidence of manual work.",
        "labelerBreakdown counts area:* LabeledEvent entries by actor kind, not unique covered items; multiple area:* events on one item increment each matching actor kind, and covered items with no recorded area:* label events add nothing.",
        "Private repositories and model confidence scores are excluded.",
      ],
    },
    open_items_needing_triage: {
      metricId: "open_items_needing_triage",
      rankingEligible: false,
      contributorCredit: false,
      repository: snapshot.repository,
      snapshotAt: snapshot.snapshotAt,
      count: needingTriage.length,
      items: needingTriage,
    },
  };
}
