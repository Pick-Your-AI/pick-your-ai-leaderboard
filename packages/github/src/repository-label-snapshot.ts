import type { GithubReadClient } from "./client.js";

export type LabelerActorKind = "human" | "triage_jev_bot" | "other_automation" | "unknown";

export interface ReviewedServiceAccount {
  login?: string | null;
  databaseId?: number | null;
  id?: string | null;
}

export interface LabelerActor {
  login: string;
  type: string;
  id: string | null;
  databaseId: number | null;
  serviceAccount: boolean;
}

export interface AreaLabelEvent {
  label: string;
  occurredAt: string;
  actorKind: LabelerActorKind;
  actor: LabelerActor | null;
}

export interface RepositoryOpenItem {
  number: number;
  kind: "issue" | "pull_request";
  state: "open";
  title: string;
  url: string;
  labels: string[];
  owners: string[];
  areaLabelEvents: AreaLabelEvent[];
}

export interface RepositoryLabelSnapshot {
  schemaVersion: "repository-label-snapshot/v1";
  repositoryId: number;
  repository: string;
  visibility: "public";
  snapshotAt: string;
  rankingEligible: false;
  contributorCredit: false;
  truncated: boolean;
  caveats: string[];
  items: RepositoryOpenItem[];
}

export interface ReadRepositoryLabelSnapshotOptions {
  client: GithubReadClient;
  source?: string;
  repository: { id: number; slug: string };
  cutoff: string;
  reviewedServiceAccounts?: readonly (string | ReviewedServiceAccount)[];
  maxPages?: number;
  assertAuthorized?: () => void;
}

export const MANDATORY_ACTOR_CAVEAT = "A user-account actor is not evidence of manual work.";

const FORBIDDEN_KEY_PATTERN = /confidence|model_?score|threshold|classifier_?score/i;
const MAX_RECURSION_DEPTH = 128;
const ISO_UTC_PATTERN = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/;
const REPOSITORY_SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/;

const ITEM_FIELDS = `
  number
  title
  url
  state
  labels(first: 100) {
    nodes { name }
    pageInfo { hasNextPage }
  }
  assignees(first: 20) {
    nodes { login }
    pageInfo { hasNextPage }
  }
  timelineItems(itemTypes: [LABELED_EVENT], first: 100) {
    nodes {
      __typename
      ... on LabeledEvent {
        createdAt
        label { name }
        actor {
          __typename
          login
          ... on User { id databaseId }
          ... on Bot { id databaseId }
        }
      }
    }
    pageInfo { hasNextPage }
  }
`;

export const OPEN_ISSUES_LABEL_SNAPSHOT_QUERY = `query($owner: String!, $name: String!, $first: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    databaseId
    nameWithOwner
    isPrivate
    visibility
    issues(states: [OPEN], first: $first, after: $after) {
      nodes {${ITEM_FIELDS}      }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

export const OPEN_PULL_REQUESTS_LABEL_SNAPSHOT_QUERY = `query($owner: String!, $name: String!, $first: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    databaseId
    nameWithOwner
    isPrivate
    visibility
    pullRequests(states: [OPEN], first: $first, after: $after) {
      nodes {${ITEM_FIELDS}      }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

interface CollectedItemRecord {
  item: RepositoryOpenItem;
  labelsTruncated: boolean;
  assigneesTruncated: boolean;
  timelineTruncated: boolean;
}

interface ServiceAccountMatcher {
  logins: Set<string>;
  databaseIds: Set<number>;
  ids: Set<string>;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseIsoUtcMs(value: unknown): number | null {
  if (typeof value !== "string" || !ISO_UTC_PATTERN.test(value)) return null;
  const date = new Date(value);
  const ms = date.getTime();
  if (!Number.isFinite(ms) || date.toISOString().slice(0, 19) !== value.slice(0, 19)) return null;
  return ms;
}

export function isAreaLabel(label: string | null | undefined): boolean {
  if (typeof label !== "string") return false;
  const trimmed = label.trim().toLowerCase();
  return trimmed.startsWith("area:") && trimmed.length > "area:".length;
}

export function assertNoForbiddenModelFields(value: unknown, seen: Set<unknown> = new Set(), depth = 0): void {
  if (value === null || typeof value !== "object") return;
  if (depth > MAX_RECURSION_DEPTH) throw new Error("invalid_label_snapshot_payload");
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const entry of value) {
      assertNoForbiddenModelFields(entry, seen, depth + 1);
    }
    return;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEY_PATTERN.test(key)) {
      throw new Error("forbidden_model_output_detected");
    }
    assertNoForbiddenModelFields(nested, seen, depth + 1);
  }
}

function compileServiceAccountMatcher(entries?: readonly (string | ReviewedServiceAccount)[]): ServiceAccountMatcher {
  const logins = new Set<string>();
  const databaseIds = new Set<number>();
  const ids = new Set<string>();
  for (const entry of entries ?? []) {
    if (typeof entry === "string") {
      const normalized = entry.trim().toLowerCase();
      if (normalized) logins.add(normalized);
    } else if (object(entry)) {
      if (typeof entry.login === "string" && entry.login.trim()) {
        logins.add(entry.login.trim().toLowerCase());
      }
      if (typeof entry.databaseId === "number" && Number.isSafeInteger(entry.databaseId) && entry.databaseId > 0) {
        databaseIds.add(entry.databaseId);
      }
      if (typeof entry.id === "string" && entry.id.trim()) {
        ids.add(entry.id.trim());
      }
    }
  }
  return { logins, databaseIds, ids };
}

function classifyActor(
  rawActor: unknown,
  matcher: ServiceAccountMatcher,
): { actorKind: LabelerActorKind; actor: LabelerActor | null } {
  if (!object(rawActor) || typeof rawActor.login !== "string" || !rawActor.login.trim()) {
    return { actorKind: "unknown", actor: null };
  }
  const rawLogin = rawActor.login.trim();
  const lowerLogin = rawLogin.toLowerCase();
  const rawType =
    typeof rawActor.__typename === "string" && rawActor.__typename.trim()
      ? rawActor.__typename.trim()
      : typeof rawActor.type === "string" && rawActor.type.trim()
        ? rawActor.type.trim()
        : "";
  const lowerType = rawType.toLowerCase();
  const id = typeof rawActor.id === "string" && rawActor.id.trim() ? rawActor.id.trim() : null;
  const databaseId =
    typeof rawActor.databaseId === "number" && Number.isSafeInteger(rawActor.databaseId) && rawActor.databaseId > 0
      ? rawActor.databaseId
      : null;

  if (lowerLogin === "pya-triage-jev[bot]" || (lowerLogin === "pya-triage-jev" && lowerType === "bot")) {
    return {
      actorKind: "triage_jev_bot",
      actor: {
        login: "pya-triage-jev[bot]",
        type: rawType || "Bot",
        id,
        databaseId,
        serviceAccount: false,
      },
    };
  }

  const isServiceAccount =
    matcher.logins.has(lowerLogin) ||
    (databaseId !== null && matcher.databaseIds.has(databaseId)) ||
    (id !== null && matcher.ids.has(id));

  if (lowerType === "bot" || lowerType === "github_app" || lowerLogin.endsWith("[bot]") || isServiceAccount) {
    return {
      actorKind: "other_automation",
      actor: {
        login: rawLogin,
        type: rawType || (lowerLogin.endsWith("[bot]") ? "Bot" : "User"),
        id,
        databaseId,
        serviceAccount: isServiceAccount,
      },
    };
  }

  if (lowerType === "user") {
    return {
      actorKind: "human",
      actor: {
        login: rawLogin,
        type: "User",
        id,
        databaseId,
        serviceAccount: false,
      },
    };
  }

  return {
    actorKind: "unknown",
    actor: {
      login: rawLogin,
      type: rawType || "Unknown",
      id,
      databaseId,
      serviceAccount: false,
    },
  };
}

function parseConnection(value: unknown): { nodes: unknown[]; hasNextPage: boolean } {
  if (
    !object(value) ||
    !Array.isArray(value.nodes) ||
    !object(value.pageInfo) ||
    typeof value.pageInfo.hasNextPage !== "boolean"
  ) {
    throw new Error("invalid_label_snapshot_payload");
  }
  return { nodes: value.nodes, hasNextPage: value.pageInfo.hasNextPage };
}

function parseItemNode(
  node: unknown,
  kind: "issue" | "pull_request",
  repository: { id: number; slug: string },
  cutoffMs: number,
  matcher: ServiceAccountMatcher,
): CollectedItemRecord {
  if (!object(node)) throw new Error("invalid_label_snapshot_payload");
  const number = node.number;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) {
    throw new Error("invalid_label_snapshot_payload");
  }
  if (typeof node.title !== "string") throw new Error("invalid_label_snapshot_payload");
  const expectedUrl = `https://github.com/${repository.slug}/${kind === "issue" ? "issues" : "pull"}/${number}`;
  if (node.url !== expectedUrl) throw new Error("public_repository_visibility_unverified");
  if (typeof node.state !== "string" || node.state.toUpperCase() !== "OPEN") {
    throw new Error("invalid_label_snapshot_payload");
  }

  const labelsConn = parseConnection(node.labels);
  const labelSet = new Set<string>();
  for (const rawLabel of labelsConn.nodes) {
    if (rawLabel === null) continue;
    if (!object(rawLabel) || typeof rawLabel.name !== "string" || !rawLabel.name.trim()) {
      throw new Error("invalid_label_snapshot_payload");
    }
    labelSet.add(rawLabel.name);
  }

  const assigneesConn = parseConnection(node.assignees);
  const ownerSet = new Set<string>();
  for (const rawAssignee of assigneesConn.nodes) {
    if (rawAssignee === null) continue;
    if (!object(rawAssignee) || typeof rawAssignee.login !== "string" || !rawAssignee.login.trim()) {
      throw new Error("invalid_label_snapshot_payload");
    }
    ownerSet.add(rawAssignee.login.trim());
  }

  const timelineConn = parseConnection(node.timelineItems);
  const areaLabelEvents: AreaLabelEvent[] = [];
  for (const rawEvent of timelineConn.nodes) {
    if (rawEvent === null) continue;
    if (!object(rawEvent)) throw new Error("invalid_label_snapshot_payload");
    if (rawEvent.__typename !== "LabeledEvent") continue;
    const occurredMs = parseIsoUtcMs(rawEvent.createdAt);
    if (occurredMs === null) throw new Error("invalid_label_snapshot_payload");
    if (!object(rawEvent.label) || typeof rawEvent.label.name !== "string") {
      throw new Error("invalid_label_snapshot_payload");
    }
    const labelName = rawEvent.label.name;
    if (occurredMs > cutoffMs || !isAreaLabel(labelName)) continue;
    const classified = classifyActor(rawEvent.actor, matcher);
    areaLabelEvents.push({
      label: labelName,
      occurredAt: rawEvent.createdAt as string,
      actorKind: classified.actorKind,
      actor: classified.actor,
    });
  }

  areaLabelEvents.sort(
    (a, b) =>
      a.occurredAt.localeCompare(b.occurredAt) ||
      a.label.localeCompare(b.label) ||
      a.actorKind.localeCompare(b.actorKind) ||
      (a.actor?.login ?? "").localeCompare(b.actor?.login ?? ""),
  );

  return {
    item: {
      number,
      kind,
      state: "open",
      title: node.title,
      url: expectedUrl,
      labels: [...labelSet].sort((a, b) => a.localeCompare(b)),
      owners: [...ownerSet].sort((a, b) => a.localeCompare(b)),
      areaLabelEvents,
    },
    labelsTruncated: labelsConn.hasNextPage,
    assigneesTruncated: assigneesConn.hasNextPage,
    timelineTruncated: timelineConn.hasNextPage,
  };
}

/** Collect metadata-only open issue and pull request area-label state for one verified public repository. */
export async function readRepositoryLabelSnapshot(
  options: ReadRepositoryLabelSnapshotOptions,
): Promise<RepositoryLabelSnapshot> {
  const { repository, cutoff } = options;
  if (
    !repository ||
    typeof repository.id !== "number" ||
    !Number.isSafeInteger(repository.id) ||
    repository.id < 1 ||
    typeof repository.slug !== "string" ||
    !REPOSITORY_SLUG_PATTERN.test(repository.slug) ||
    [".", ".."].includes(repository.slug.split("/")[1] ?? "")
  ) {
    throw new Error("public_repository_visibility_unverified");
  }
  const cutoffMs = parseIsoUtcMs(cutoff);
  if (cutoffMs === null) throw new Error("invalid_label_snapshot_cutoff");
  const maxPages = options.maxPages ?? 100;
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) {
    throw new RangeError("maxPages must be a positive integer");
  }
  options.assertAuthorized?.();

  const [owner, name] = repository.slug.split("/") as [string, string];
  const matcher = compileServiceAccountMatcher(options.reviewedServiceAccounts);
  const scopedClient = options.client.forRepository(repository.id);
  const source = options.source ?? `repository:${repository.id}:label-snapshot`;

  const collect = async (kind: "issue" | "pull_request"): Promise<CollectedItemRecord[]> => {
    const connectionField = kind === "issue" ? "issues" : "pullRequests";
    const query = kind === "issue" ? OPEN_ISSUES_LABEL_SNAPSHOT_QUERY : OPEN_PULL_REQUESTS_LABEL_SNAPSHOT_QUERY;
    const records = await scopedClient.scanGraphql<CollectedItemRecord>({
      source,
      key: `repository-label-snapshot:v1:${repository.id}:${kind}:${cutoff}`,
      query,
      variables: { owner, name },
      maxPages,
      ...(options.assertAuthorized ? { assertAuthorized: options.assertAuthorized } : {}),
      select(data) {
        assertNoForbiddenModelFields(data);
        const repo = object(data) && object(data.repository) ? data.repository : null;
        if (
          !repo ||
          repo.isPrivate !== false ||
          repo.visibility !== "PUBLIC" ||
          repo.databaseId !== repository.id ||
          repo.nameWithOwner !== repository.slug
        ) {
          throw new Error("public_repository_visibility_unverified");
        }
        const connection = repo[connectionField];
        if (!object(connection) || !Array.isArray(connection.nodes) || !object(connection.pageInfo)) {
          throw new Error("invalid_label_snapshot_payload");
        }
        return {
          nodes: connection.nodes.map((node) => parseItemNode(node, kind, repository, cutoffMs, matcher)),
          pageInfo: connection.pageInfo as { hasNextPage: boolean; endCursor: string | null },
        };
      },
    });
    assertNoForbiddenModelFields(records);
    return records;
  };

  const [issueRecords, pullRequestRecords] = await Promise.all([collect("issue"), collect("pull_request")]);
  const deduped = new Map<string, CollectedItemRecord>();
  for (const record of [...issueRecords, ...pullRequestRecords]) {
    const key = `${record.item.kind}:${record.item.number}`;
    deduped.set(key, record);
  }

  const sorted = [...deduped.values()].sort(
    (a, b) => a.item.kind.localeCompare(b.item.kind) || a.item.number - b.item.number,
  );

  const labelsTruncatedItems: string[] = [];
  const assigneesTruncatedItems: string[] = [];
  const timelineTruncatedItems: string[] = [];
  for (const record of sorted) {
    const ref = `${record.item.kind}#${record.item.number}`;
    if (record.labelsTruncated) labelsTruncatedItems.push(ref);
    if (record.assigneesTruncated) assigneesTruncatedItems.push(ref);
    if (record.timelineTruncated) timelineTruncatedItems.push(ref);
  }

  const caveats: string[] = [MANDATORY_ACTOR_CAVEAT];
  if (labelsTruncatedItems.length > 0) {
    caveats.push(
      `Labels pagination truncated (hasNextPage=true) on ${labelsTruncatedItems.length} item(s): ${labelsTruncatedItems.join(", ")}.`,
    );
  }
  if (assigneesTruncatedItems.length > 0) {
    caveats.push(
      `Assignees pagination truncated (hasNextPage=true) on ${assigneesTruncatedItems.length} item(s): ${assigneesTruncatedItems.join(", ")}.`,
    );
  }
  if (timelineTruncatedItems.length > 0) {
    caveats.push(
      `LABELED_EVENT timeline pagination truncated (hasNextPage=true) on ${timelineTruncatedItems.length} item(s): ${timelineTruncatedItems.join(", ")}.`,
    );
  }

  return {
    schemaVersion: "repository-label-snapshot/v1",
    repositoryId: repository.id,
    repository: repository.slug,
    visibility: "public",
    snapshotAt: cutoff,
    rankingEligible: false,
    contributorCredit: false,
    truncated:
      labelsTruncatedItems.length > 0 || assigneesTruncatedItems.length > 0 || timelineTruncatedItems.length > 0,
    caveats,
    items: sorted.map((record) => record.item),
  };
}
