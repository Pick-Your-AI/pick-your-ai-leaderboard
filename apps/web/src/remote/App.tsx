import { ContributorRecognition, EditorialSpotlights } from "./Recognition.tsx";
import { FirstContributionsEntry } from "./OverviewDiscovery.tsx";
import { PublicScopeControls, PublicScopeProvenance, RequestedScope } from "./PublicScope.tsx";
import { Programs } from "./Programs.tsx";
import {
  programDirectoryAsset,
  programRoute,
  readProgramDirectory,
  type ProgramDirectory,
  type ProgramRecord,
} from "./program-directory.ts";
import { selectionScope } from "./public-scope.ts";
import { resultExplanation, resultHeadline } from "./result-wording.ts";
import { ContributorParticipation } from "./Participation.tsx";
import { ContributorOrganizationHistory } from "./ParticipationHistory.tsx";
import { EvidenceDrawer, EvidenceProof, Receipt } from "./Evidence.tsx";
import { isProofTransition, proofHref, readProof, withoutProof } from "./proof.ts";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  actorFilterLabels,
  publicScopeKey,
  supportsPullRequestMergeTarget,
  type MetricDefinition,
  type MetricRegistry,
} from "@pick-your-ai/contracts";
import { startLiveUpdates, type LiveState } from "@pick-your-ai/service/live-client";
import { trackPage } from "../lib/analytics.ts";
import { AnalyticsNotice } from "../components/AnalyticsNotice.tsx";
import { applyThemePreference, readThemePreference, type ThemePreference } from "../lib/theme.ts";
import { ActivityFeed, ActivityProofs } from "./Activity.tsx";
import { ActivityBurstGroups, CompactActivityFeed } from "./ActivityBursts.tsx";
import {
  activityBurstDetail,
  activityBursts,
  type ActivityBurstDetail,
  type ActivityBursts,
} from "./activity-bursts.ts";
import { RegistryCatalog, RegistryMetadata } from "./Registry.tsx";
import {
  OverviewAcceptedWork,
  OverviewNavigation,
  overviewActivitySelection,
  type OverviewActivityState,
} from "./Overview.tsx";
import { MethodDefinition } from "./MethodDefinition.tsx";
import { SnapshotCoverage } from "./Coverage.tsx";
import { ContributionPolicies } from "./ContributionPolicies.tsx";
import { ProjectGroups } from "./ProjectGroups.tsx";
import { RankComparisonControls } from "./RankComparison.tsx";
import { BoardTable } from "./BoardTable.tsx";
import { PublishedWindowPicker } from "./PublishedWindows.tsx";
import { windowStartHref } from "./published-windows.ts";
import { TimeZoneOptions, WindowBounds } from "../components/DisplayTimeZone.tsx";
import { FailureDetail } from "./FailureDetail.tsx";
import { failureTitle, liveDataMissing, pageLinkInvalid } from "./failure.ts";
import { NotFound } from "./NotFound.tsx";
import { SiteFooter, SiteHeader } from "./SiteChrome.tsx";
import { LastVerifiedSnapshot, type SnapshotReference } from "./LastVerifiedSnapshot.tsx";
import {
  discoverMetrics,
  isCatalogPath,
  registryMetric,
  validateCatalogRoute,
  verifyBoardDefinition,
} from "./registry.ts";
import {
  activity,
  activityDetail,
  type Activity,
  type ActivityDetail,
  apiBase,
  board,
  controlsNavigationBase,
  directory,
  portfolioParameters,
  catalog,
  exportPage,
  health,
  liveParameters,
  metadata,
  parameters,
  profile,
  publicLink,
  rankComparisonPath,
  ReadFailure,
  request,
  selection,
  uiHref,
  type Board,
  type Directory,
  type CategoryTotal,
  type Diagnostic,
  type DisabledMetric,
  type Evidence,
  type Health,
  type Metadata,
  type Profile,
  type Selection,
} from "./client.ts";

type Data =
  | { kind: "overview" }
  | { kind: "catalog" }
  | { kind: "programs"; directory: ProgramDirectory; program: ProgramRecord | null }
  | { kind: "method"; metricId: string }
  | { kind: "health"; value: Health }
  | { kind: "board"; value: Board }
  | { kind: "activity"; value: Activity }
  | { kind: "activity-detail"; value: ActivityDetail }
  | { kind: "activity-bursts"; value: ActivityBursts }
  | { kind: "activity-burst-detail"; value: ActivityBurstDetail }
  | { kind: "directory"; value: Directory }
  | { kind: "profile"; value: Profile }
  | { kind: "evidence"; value: Evidence & Metadata }
  | { kind: "unavailable" };
type State =
  | { status: "loading" }
  | { status: "error"; error: ReadFailure }
  | { status: "directory"; data: Extract<Data, { kind: "programs" }> }
  | { status: "ready"; data: Data; registry: MetricRegistry };
const unknownLiveState: LiveState = { transport: "unavailable", freshness: "unknown", checkedAt: null };
function CurrentFreshness({ value }: { value: LiveState }) {
  const transport = {
    stream: "Connected for snapshot notices",
    polling: "Polling for updates",
    paused: "Paused while this page is hidden",
    unavailable: "Update checks unavailable",
  }[value.transport];
  const freshness = {
    unknown: "Unknown",
    recently_reconciled: "Recently reconciled",
    stale_or_degraded: "Stale or degraded",
  }[value.freshness];
  return (
    <section aria-label="Current source freshness" className="notice notice-info">
      <h2>Current source freshness</h2>
      <p>Update connection: {transport}.</p>
      <p>Source freshness: {freshness}.</p>
      <p>
        {value.checkedAt ? (
          <>
            Last successful health check: <time dateTime={value.checkedAt}>{value.checkedAt}</time>.
          </>
        ) : (
          "No successful health check for this scope."
        )}
      </p>
      <p>This check describes the current publication. A pinned snapshot retains its own source dates.</p>
    </section>
  );
}
const fallback: Selection = {
  actors: "all",
  organization: "Pick-Your-AI",
  repository: null,
  workstream: null,
  start: null,
  end: null,
  snapshot: null,
  limit: "50",
  cursor: null,
  metric: "pr_opened",
  search: null,
  category: null,
};
const decode = (value: string) => {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new ReadFailure(400, "invalid_route");
  }
};
const name = (actor: Profile["actor"], actorId: string) => actor.displayName ?? actor.login ?? actorId;
/** Addresses this reader can show. Anything else is a not-found page, never a default board. */
const isPublicRoute = (path: string) =>
  path === "/" ||
  /^\/(?:leaderboards|methodology|contributors|activity|coverage|health|live|corrections)$/.test(path) ||
  /^\/(?:leaderboards|methodology|contributors|contributions|projects)\/[^/]+$/.test(path) ||
  /^\/programs(?:\/|$)/.test(path) ||
  /^\/activity\/(?:bursts|(?:bursts\/)?[a-f0-9]{64})$/.test(path);
const title = (path: string) =>
  path === "/"
    ? "Public contribution evidence"
    : path === "/programs" || path.startsWith("/programs/")
      ? "Program directory"
      : path.startsWith("/contributions/")
        ? "Contribution evidence"
        : path.startsWith("/contributors/")
          ? "Contributor portfolio"
          : path.startsWith("/methodology")
            ? "Methodology"
            : path === "/leaderboards"
              ? "Measures"
              : path === "/contributors"
                ? "Contributor directory"
                : path === "/activity" || path.startsWith("/activity/")
                  ? "Public activity"
                  : path === "/coverage" || path === "/health"
                    ? "Source coverage and health"
                    : path === "/live"
                      ? "Live board"
                      : path === "/corrections"
                        ? "Corrections and privacy"
                        : "Contribution board";
const pageTitle = (path: string) => (isPublicRoute(path) ? title(path) : "Page not found");
function Source({ href, children }: { href: string | null | undefined; children: React.ReactNode }) {
  const safe = publicLink(href);
  return safe ? (
    <a href={safe} rel="noreferrer nofollow">
      {children}
    </a>
  ) : (
    <span>Public source link unavailable</span>
  );
}
function ControlsEntry() {
  const configured = import.meta.env.VITE_PUBLIC_CONTROLS_BASE;
  if (!configured) return <p>No protected contributor-controls endpoint is configured.</p>;
  try {
    return (
      <p>
        <a href={`${controlsNavigationBase(configured)}/auth/login`}>Open configured account authentication</a>. This
        public UI does not implement private request forms or name a staffed privacy destination.
      </p>
    );
  } catch {
    return <p>The configured contributor-controls URL is invalid.</p>;
  }
}
function Value({
  result,
  diagnostic,
  pending = diagnostic?.pending,
}: {
  result: Board["rows"][number]["result"];
  diagnostic?: Diagnostic | undefined;
  pending?: Board["rows"][number]["pending"] | undefined;
}) {
  return (
    <>
      <strong>{resultHeadline(result)}</strong>{" "}
      {pending && (pending.valueClass === "qualified" ? "accepted" : pending.valueClass)}{" "}
      <span className="muted">{resultExplanation(result)}</span>
      <p className="small">
        {pending?.count == null ? "Pending unknown" : `${pending.count.toLocaleString()} pending`}
        {pending?.state === "partial" ? " (partial coverage)" : ""}; pending work is not ranked.
      </p>
      {diagnostic && (
        <p className="small">
          Numerator {diagnostic.numerator ?? "unknown"}; denominator {diagnostic.denominator ?? "unknown"}; samples{" "}
          {diagnostic.sampleCount}; censored {diagnostic.censored}; missing readiness {diagnostic.missingReadiness}; p75{" "}
          {diagnostic.p75 ?? "unknown"}.
        </p>
      )}
    </>
  );
}
function Meta({ value, selected }: { value: Metadata; selected: Selection }) {
  return (
    <section aria-label="Snapshot provenance" className="notice notice-info">
      <p>
        Snapshot <strong>{value.snapshotId}</strong> · revision {value.revision} · generated{" "}
        <time dateTime={value.generatedAt}>{value.generatedAt}</time>
      </p>
      <p>
        Definition {value.metricDefinitionVersion} · computation {value.computationVersion} · current publication
        controls {value.policyVersion}
      </p>
      <p>
        {selected.start ?? "All-time materialized scope"}
        {selected.end ? ` to ${selected.end} (exclusive)` : ""} · {selected.organization}
        {selected.repository ? ` · repository ${selected.repository}` : ""}
        {selected.workstream ? ` · workstream ${selected.workstream}` : ""}
        {` · ${actorFilterLabels[value.actorFilter ?? "all"]}`}
      </p>
      <PublicScopeProvenance scope={value.scope} />
      <WindowBounds start={selected.start} end={selected.end} timeZone={selected.timeZone ?? "UTC"} />
      <a data-api-nav href={uiHref(location.pathname, selected, { snapshot: value.snapshotId })}>
        Permalink to this snapshot
      </a>
      {value.disabledMetrics.length > 0 && (
        <section aria-label="Disabled measures">
          <h3>Disabled measures</h3>
          {value.disabledMetrics.map((item) => (
            <DisabledMetricPolicy key={item.id} value={item} />
          ))}
        </section>
      )}
    </section>
  );
}
function DisabledMetricPolicy({ value }: { value: DisabledMetric }) {
  return (
    <div>
      <p>
        <strong>{value.id}</strong>: This measure is currently disabled. Values are unavailable, not zero.
      </p>
      <p>Historical policy version: {value.policyVersion ?? "Unavailable"}.</p>
      {value.policyLink ? (
        <Source href={value.policyLink}>Historical policy source</Source>
      ) : (
        <p>Historical policy link unavailable.</p>
      )}
    </div>
  );
}
function Filters({
  selected,
  path,
  navigate,
}: {
  selected: Selection;
  path: string;
  navigate: (href: string) => void;
}) {
  return (
    <details className="method">
      <summary>Exact scope and snapshot</summary>
      <form
        className="remote-filters"
        onSubmit={(event) => {
          event.preventDefault();
          const input = new FormData(event.currentTarget);
          const params = new URLSearchParams();
          for (const key of [
            "organization",
            "repository",
            "workstream",
            "context",
            "project",
            "start",
            "end",
            "snapshot",
            "limit",
            "metric",
            "search",
            "category",
            "actors",
            "compare",
            "compareStart",
            "compareEnd",
            "tz",
          ]) {
            const value = String(input.get(key) ?? "").trim();
            if (value) params.set(key, value);
          }
          const roles = input.getAll("role").map(String);
          if (roles.length) params.set("role", roles.join(","));
          // A branch is an exact native ref name; never trim or normalize it.
          const branch = String(input.get("branch") ?? "");
          if (branch !== "") params.set("branch", branch);
          // Existing pins and cursors identify one complete scope. An explicitly
          // changed pin remains reviewable; an unchanged old pin is not reused.
          try {
            const next = selection(params.toString(), { comparison: rankComparisonPath(path) });
            if (
              publicScopeKey(selectionScope(next)) !== publicScopeKey(selectionScope(selected)) ||
              (next.actors ?? "all") !== (selected.actors ?? "all")
            ) {
              if (next.snapshot === selected.snapshot) params.delete("snapshot");
            }
          } catch {
            // The normal route boundary displays the bounded invalid selection.
          }
          if (isCatalogPath(path)) {
            if (selected.catalogQuery) params.set("q", selected.catalogQuery);
            if (selected.department) params.set("department", selected.department);
          }
          params.set("ui", "api");
          // A metric page names its metric in the path, so an edited metric moves to that metric's page.
          const metric = params.get("metric");
          const metricPage = isCatalogPath(path) ? null : /^\/(leaderboards|methodology)\/[^/]+$/.exec(path);
          const target = metricPage && metric ? `/${metricPage[1]}/${encodeURIComponent(metric)}` : path;
          navigate(`${target}?${params}`);
        }}
      >
        <p>
          Use one stable repository/workstream ID. Dates are paired canonical UTC timestamps; blank dates request an
          explicitly materialized all-time scope. Unsupported scopes remain unavailable.
        </p>
        <input type="hidden" name="tz" value={selected.timeZone ?? "UTC"} />
        <label>
          Activity selection
          <select name="actors" defaultValue={selected.actors ?? "all"}>
            <option value="all">All activity</option>
            <option value="user">User accounts</option>
            <option value="automation">Automation</option>
          </select>
        </label>
        <p className="small">
          User accounts can run automation. Automation includes classified automation accounts and positively known
          automated execution. These views may overlap. Account type and unknown execution do not certify manual work or
          detect AI assistance.
        </p>
        <PublicScopeControls selected={selected} />
        <label>
          Merge target at merge
          <input name="branch" defaultValue={selected.branch ?? ""} placeholder="Exact branch name" />
        </label>
        <p className="small">
          Choose one repository and a merged PR, merge-operator or verified coauthor measure. This filter uses the
          recorded merge event, not the PR's current target. Missing merge evidence remains unknown.
        </p>
        {(["organization", "repository", "workstream", "start", "end", "snapshot", "limit", "metric"] as const).map(
          (key) => (
            <label key={key}>
              {key}
              <input
                name={key}
                defaultValue={selected[key] ?? ""}
                placeholder={key === "start" || key === "end" ? "YYYY-MM-DDTHH:mm:ss.000Z" : ""}
              />
            </label>
          ),
        )}
        {(path.startsWith("/contributors") || path === "/activity" || path.startsWith("/activity/")) && (
          <>
            <input type="hidden" name="category" value={selected.category ?? ""} />
            {path === "/contributors" && <input type="hidden" name="search" value={selected.search ?? ""} />}
          </>
        )}
        {rankComparisonPath(path) &&
          selected.compare &&
          (["compare", "compareStart", "compareEnd"] as const).map((key) => (
            <input key={key} type="hidden" name={key} value={selected[key] ?? ""} />
          ))}
        <button className="button" type="submit">
          Read exact scope
        </button>
      </form>
    </details>
  );
}
function Methods({ metric, registry, meta }: { metric: MetricDefinition; registry: MetricRegistry; meta?: Metadata }) {
  const method = meta?.methodology.find((item) => item.metricId === metric.id);
  return (
    <section className="section">
      <h2>{metric.name}</h2>
      <p>Definition policy {registry.policy_version}. Definition details do not certify a published measurement.</p>
      <MethodDefinition metric={metric} />
      <dl className="receipt">
        <dt>Published policy</dt>
        <dd>
          {method ? (
            <>
              {method.policyVersion} · signature <span className="mono">{method.policySignature}</span>
              <br />
              <Source href={method.policyLink}>Reviewed policy source</Source>
            </>
          ) : (
            "No published policy signature supplied for this selection."
          )}
        </dd>
      </dl>
      <RegistryMetadata registry={registry} metric={metric} />
      <p>Registry presence alone does not enable a measure or prove source coverage.</p>
    </section>
  );
}
function CategoryCounts({ categories, registry }: { categories: CategoryTotal[]; registry: MetricDefinition[] }) {
  return (
    <ul>
      {categories.map((item) => (
        <li key={item.metricId}>
          {registry.find((metric) => metric.id === item.metricId)?.name ?? item.metricId}: {item.observed} observed;{" "}
          {item.pending} in progress; {item.accepted} independently accepted; {item.unknown} acceptance unknown
        </li>
      ))}
    </ul>
  );
}

// A completed snapshot batch owns one polite summary before another can advance.
// This interval is an interface policy, not a source or privacy-read throttle.
const applicationIntervalMs = 1_000;

export function RemoteApp() {
  const [url, setUrl] = useState(() => ({ pathname: location.pathname, search: location.search }));
  const urlRef = useRef(url);
  urlRef.current = url;
  const proofOpener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    document.title = `${pageTitle(url.pathname)} · Pick Your AI Credits`;
    trackPage();
  }, [url.pathname]);
  const [state, setState] = useState<State>({ status: "loading" });
  const [overviewActivity, setOverviewActivity] = useState<OverviewActivityState>({ status: "loading" });
  const [checking, setChecking] = useState(false);
  const [windowsOpen, setWindowsOpen] = useState(false);
  const [live, setLive] = useState<{ base: string; scope: string; value: LiveState } | null>(null);
  const [nonce, setNonce] = useState(0),
    [heldPin, setHeldPin] = useState<string | null>(null);
  const [follow, setFollow] = useState(false),
    [pointerInside, setPointerInside] = useState(false),
    [focusInside, setFocusInside] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  type ApplyBatch = {
    sequence: number;
    location: typeof url;
    snapshotId: string;
    phase: "reading" | "committing";
  };
  const [applyBatch, setApplyBatch] = useState<ApplyBatch | null>(null);
  const [requestedPin, setRequestedPin] = useState<{ location: typeof url; pin: string } | null>(null);
  const [applyFocusLocation, setApplyFocusLocation] = useState<typeof url | null>(null);
  const [updatesFocusLocation, setUpdatesFocusLocation] = useState<typeof url | null>(null);
  const [applicationWake, setApplicationWake] = useState(0);
  const applying = useRef<ApplyBatch | null>(null);
  const applicationSequence = useRef(0);
  const readGeneration = useRef(0);
  const verifiedRead = useRef<{
    location: typeof url;
    snapshotId: string;
    generation: number;
  } | null>(null);
  const lastApplication = useRef<{ location: typeof url; completedAt: number } | null>(null);
  const applicationTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [theme, setTheme] = useState<ThemePreference>(readThemePreference);
  const [reduced, setReduced] = useState(() => matchMedia("(prefers-reduced-motion: reduce)").matches);
  const updatesRegion = useRef<HTMLElement>(null);
  const applyControl = useRef<HTMLButtonElement>(null);
  const region = useRef<HTMLDivElement>(null),
    heading = useRef<HTMLHeadingElement>(null),
    focusOnLoad = useRef(false);
  const active = useRef<AbortController | null>(null);
  const activeExport = useRef<AbortController | null>(null);
  const displayedPage = useRef<{ location: string; href: string } | null>(null);
  const lastVerified = useRef<(SnapshotReference & { location: typeof url }) | null>(null);
  const cancelApplication = useCallback((restoreCommittedPin = true) => {
    readGeneration.current += 1;
    verifiedRead.current = null;
    applying.current = null;
    active.current?.abort();
    activeExport.current?.abort();
    if (applicationTimer.current !== null) clearTimeout(applicationTimer.current);
    applicationTimer.current = null;
    setApplyBatch(null);
    setAnnouncement("");
    // Failure keeps its request key stable so cleanup cannot trigger a hidden
    // fallback read. A later authorized refresh selects the committed pin.
    if (restoreCommittedPin) setRequestedPin(null);
  }, []);
  const preserveDisplayedPage = useCallback(() => {
    // Make the previous page reproducible when Back is used after a new head arrives.
    // Store only the pin in the URL; no contributor response is kept in browser history.
    if (displayedPage.current?.location === `${location.pathname}${location.search}`)
      history.replaceState(null, "", displayedPage.current.href);
  }, []);
  const navigate = useCallback(
    (href: string) => {
      preserveDisplayedPage();
      history.pushState(null, "", href);
      cancelApplication();
      setOverviewActivity({ status: "loading" });
      setState({ status: "loading" });
      setHeldPin(null);
      setFollow(false);
      focusOnLoad.current = true;
      setUrl({ pathname: location.pathname, search: location.search });
      window.scrollTo(0, 0);
    },
    [preserveDisplayedPage, cancelApplication],
  );
  useEffect(
    () => () => {
      readGeneration.current += 1;
      applying.current = null;
      verifiedRead.current = null;
      active.current?.abort();
      activeExport.current?.abort();
      if (applicationTimer.current !== null) clearTimeout(applicationTimer.current);
    },
    [],
  );
  useEffect(() => {
    const pop = () => {
      const next = { pathname: location.pathname, search: location.search };
      const drawerOnly = isProofTransition(urlRef.current, next);
      cancelApplication();
      setOverviewActivity({ status: "loading" });
      if (!drawerOnly) {
        setState({ status: "loading" });
        setHeldPin(null);
        focusOnLoad.current = true;
      }
      setUrl(next);
    };
    addEventListener("popstate", pop);
    return () => removeEventListener("popstate", pop);
  }, [cancelApplication]);
  useEffect(() => {
    const media = matchMedia("(prefers-reduced-motion: reduce)");
    const change = () => setReduced(media.matches);
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  useEffect(() => applyThemePreference(theme), [theme]);
  const parsed = useMemo(() => {
    try {
      if (!isPublicRoute(url.pathname)) throw new ReadFailure(404, "unknown_page");
      const selected = selection(url.search, { comparison: rankComparisonPath(url.pathname) });
      validateCatalogRoute(url.pathname, url.search);
      const program = programRoute(url.pathname);
      if (
        selected.proof &&
        (!selected.snapshot ||
          !(
            /^\/leaderboards\/[^/]+$/.test(url.pathname) ||
            /^\/projects\/[^/]+$/.test(url.pathname) ||
            url.pathname === "/live"
          ))
      )
        throw new ReadFailure(400, "invalid_proof_selection");
      const project = /^\/projects\/([^/]+)$/.exec(url.pathname);
      const metric = /^\/(?:leaderboards|methodology)\/([^/]+)$/.exec(url.pathname);
      const routeId = (value: string) => {
        const id = decode(value);
        if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(id)) throw new ReadFailure(400, "invalid_route");
        return id;
      };
      if (project) {
        const id = routeId(project[1]!);
        if (selected.workstream && selected.workstream !== id)
          throw new ReadFailure(400, "conflicting_workstream_selection");
        selected.workstream = id;
      }
      if (metric && metric[1] !== "changes") {
        const id = routeId(metric[1]!);
        if (new URLSearchParams(url.search).has("metric") && selected.metric !== id)
          throw new ReadFailure(400, "conflicting_metric_selection");
        selected.metric = id;
      }
      if (selected.branch !== undefined && !supportsPullRequestMergeTarget(selected.metric))
        throw new ReadFailure(400, "unsupported_merge_target_metric");
      const base = apiBase(import.meta.env.VITE_PUBLIC_API_BASE || "/api/v1");
      const liveScope =
        program !== false || isCatalogPath(url.pathname) || /^\/methodology\/[^/]+$/.test(url.pathname)
          ? null
          : liveParameters(base, selected).toString();
      return { selected, base, liveScope, error: null };
    } catch (error) {
      // Keep the path's own metric, or every link back to this page would conflict with it.
      const metric = isCatalogPath(url.pathname)
        ? null
        : /^\/(?:leaderboards|methodology)\/([A-Za-z0-9_.:-]{1,200})$/.exec(url.pathname);
      return {
        selected: metric ? { ...fallback, metric: metric[1]! } : fallback,
        base: "",
        liveScope: null,
        error: error instanceof ReadFailure ? error : new ReadFailure(400, "invalid_selection"),
      };
    }
  }, [url]);
  const { selected } = parsed;
  const startHref = useMemo(() => {
    if (parsed.error) return null;
    try {
      return windowStartHref(selected);
    } catch (error) {
      // A bounded new-entry link must never substitute broader filters or break the current reader.
      if (error instanceof ReadFailure) return null;
      throw error;
    }
  }, [selected, parsed.error]);
  const refresh = useCallback(() => {
    cancelApplication();
    setOverviewActivity({ status: "loading" });
    setChecking(true);
    setNonce((value) => value + 1);
  }, [cancelApplication]);
  // Registry-only pages do not require a source snapshot. Snapshot subscriptions
  // follow the current scope, never a historical pin, cursor or proof selection.
  const liveScope = parsed.liveScope;
  const liveState = live?.base === parsed.base && live.scope === liveScope ? live.value : unknownLiveState;
  useEffect(() => {
    if (liveScope === null) return;
    const base = new URL(parsed.base);
    return startLiveUpdates({
      basePath: base.pathname.replace(/\/$/, ""),
      scope: Object.fromEntries(new URLSearchParams(liveScope)),
      onState: (value) => setLive({ base: parsed.base, scope: liveScope, value }),
      // A notice invalidates the complete public projection even while a reader
      // holds an older snapshot. Existing hold/apply controls govern reordering.
      onSnapshot: refresh,
      validateNotice: (body) => {
        metadata(body, { ...selected, snapshot: null });
      },
      validateHealth: (body) => {
        health(body, { ...selected, snapshot: null });
      },
      fetch: (input, init) => fetch(new URL(String(input), base.origin), init),
      ...(globalThis.EventSource
        ? { eventSource: (path: string) => new EventSource(new URL(path, base.origin), { withCredentials: false }) }
        : {}),
    });
  }, [parsed.base, liveScope, refresh]);
  // Revalidate selected data even under a snapshot pin. Old aggregates are never a privacy cache.
  useEffect(() => {
    const revalidate = () => {
      if (document.visibilityState === "visible") refresh();
      else {
        cancelApplication();
        setOverviewActivity({ status: "loading" });
        setState({ status: "loading" });
      }
    };
    const timer = setInterval(revalidate, 20_000);
    addEventListener("focus", revalidate);
    document.addEventListener("visibilitychange", revalidate);
    return () => {
      clearInterval(timer);
      removeEventListener("focus", revalidate);
      document.removeEventListener("visibilitychange", revalidate);
    };
  }, [refresh, cancelApplication]);
  // The request key stays stable when a verified target becomes committed.
  // Canceling an errored batch does not itself issue another request.
  const readPin = selected.snapshot ?? (requestedPin?.location === url ? requestedPin.pin : heldPin);
  useEffect(() => {
    const controller = new AbortController();
    const generation = ++readGeneration.current;
    active.current = controller;
    verifiedRead.current = null;
    setOverviewActivity({ status: "loading" });
    // A hidden overview may load registry navigation, never a source snapshot or contributor data.
    const hiddenOverview = document.visibilityState !== "visible" && url.pathname === "/" && applying.current === null;
    if (document.visibilityState !== "visible" && !hiddenOverview) return () => controller.abort();
    if (parsed.error) {
      cancelApplication(false);
      setChecking(false);
      setState({ status: "error", error: parsed.error });
      return () => controller.abort();
    }
    const pin = readPin;
    const candidate = applying.current;
    const batch =
      candidate?.location === url && candidate.snapshotId === pin && candidate.phase === "reading" ? candidate : null;
    const exact: Selection = { ...selected, snapshot: pin };
    const qs = parameters(exact);
    const boardQuery = parameters(exact, { board: true, cursor: selected.cursor });
    const load = async (): Promise<Data> => {
      if (hiddenOverview) return { kind: "overview" };
      const path = url.pathname;
      const programId = programRoute(path);
      if (programId !== false) {
        const asset = programDirectoryAsset(import.meta.env.BASE_URL, location.origin);
        const directory = await readProgramDirectory(asset, selected.organization, controller.signal);
        const program = programId === null ? null : directory.programs.find((entry) => entry.id === programId);
        if (program === undefined) throw new ReadFailure(404, "unknown_program");
        return { kind: "programs", directory, program };
      }
      if (isCatalogPath(path)) return { kind: "catalog" };
      if (/^\/methodology\/[^/]+$/.test(path)) return { kind: "method", metricId: exact.metric };
      if (path === "/" || path === "/health" || path === "/coverage")
        return { kind: "health", value: health(await request(parsed.base, "health", qs, controller.signal), exact) };
      const actor = /^\/contributors\/([^/]+)$/.exec(path),
        contribution = /^\/contributions\/([^/]+)$/.exec(path);
      if (actor) {
        const id = decode(actor[1]!);
        const data = profile(
          await request(
            parsed.base,
            `contributors/${encodeURIComponent(id)}`,
            portfolioParameters(exact),
            controller.signal,
          ),
          exact,
        );
        if (data.actorId !== id) throw new ReadFailure(502, "api_actor_mismatch");
        return { kind: "profile", value: data };
      }
      if (path === "/contributors")
        return {
          kind: "directory",
          value: directory(
            await request(parsed.base, "contributors", portfolioParameters(exact, true), controller.signal),
            exact,
          ),
        };
      if (contribution) {
        const id = decode(contribution[1]!);
        return { kind: "evidence", value: await readProof(parsed.base, id, exact, controller.signal) };
      }
      if (path === "/activity/bursts" || (path === "/activity" && exact.cursor === null))
        return {
          kind: "activity-bursts",
          value: activityBursts(
            await request(parsed.base, "activity-bursts", portfolioParameters(exact), controller.signal),
            exact,
          ),
        };
      const activityBurst = /^\/activity\/bursts\/([a-f0-9]{64})$/.exec(path);
      if (activityBurst) {
        const value = activityBurstDetail(
          await request(
            parsed.base,
            `activity-bursts/${activityBurst[1]}`,
            portfolioParameters(exact),
            controller.signal,
          ),
          exact,
        );
        if (value.burst.burstId !== activityBurst[1]) throw new ReadFailure(502, "api_activity_burst_mismatch");
        return { kind: "activity-burst-detail", value };
      }
      // Existing /activity?cursor=... bookmarks retain the original v1 group cursor contract.
      if (path === "/activity")
        return {
          kind: "activity",
          value: activity(await request(parsed.base, "activity", portfolioParameters(exact), controller.signal), exact),
        };
      const activityGroup = /^\/activity\/([a-f0-9]{64})$/.exec(path);
      if (activityGroup) {
        const value = activityDetail(
          await request(parsed.base, `activity/${activityGroup[1]}`, portfolioParameters(exact), controller.signal),
          exact,
        );
        if (value.group.groupId !== activityGroup[1]) throw new ReadFailure(502, "api_activity_group_mismatch");
        return { kind: "activity-detail", value };
      }
      if (/^\/leaderboards\/[^/]+$/.test(path) || path === "/live" || /^\/projects\/[^/]+$/.test(path))
        return {
          kind: "board",
          value: board(await request(parsed.base, "boards", boardQuery, controller.signal, exact), exact),
        };
      return { kind: "unavailable" };
    };
    const readRegistry = request(parsed.base, "metrics", new URLSearchParams(), controller.signal).then(catalog);
    // The program directory is this site's own static asset, readable without the API registry.
    const registryRead: Promise<MetricRegistry | null> =
      programRoute(url.pathname) === false ? readRegistry : readRegistry.catch(() => null);
    void Promise.all([registryRead, load()])
      .then(([registry, data]) => {
        if (
          controller.signal.aborted ||
          generation !== readGeneration.current ||
          urlRef.current !== url ||
          (document.visibilityState !== "visible" && data.kind !== "overview")
        )
          return;
        if (batch && applying.current !== batch) return;
        if (!registry) {
          if (data.kind !== "programs") return;
          lastVerified.current = null;
          displayedPage.current = null;
          setChecking(false);
          setState({ status: "directory", data });
          return;
        }
        if ("value" in data && registry.policy_version !== data.value.metricDefinitionVersion)
          throw new ReadFailure(409, "metric_definition_unavailable");
        if (data.kind === "method") registryMetric(registry, data.metricId);
        if (data.kind === "catalog") discoverMetrics(registry, selected);
        if (data.kind === "board") verifyBoardDefinition(registry, data.value.metric);
        if (batch && (!("value" in data) || data.value.snapshotId !== batch.snapshotId))
          throw new ReadFailure(502, "api_snapshot_mismatch");
        verifiedRead.current =
          "value" in data ? { location: url, snapshotId: data.value.snapshotId, generation } : null;
        // Retain only a dated reference after every response/registry check.
        // It belongs to this selection, never a cache of contributor content.
        lastVerified.current =
          "value" in data
            ? { location: url, snapshotId: data.value.snapshotId, generatedAt: data.value.generatedAt }
            : null;
        setChecking(false);
        // Explicit pins are already reproducible, including proof URLs and their
        // drawer history marker. Only an implicit displayed selection needs pinning.
        if ("value" in data && !selected.snapshot)
          displayedPage.current = {
            location: `${url.pathname}${url.search}`,
            href: uiHref(url.pathname, selected, { snapshot: data.value.snapshotId, cursor: selected.cursor }),
          };
        else displayedPage.current = null;
        if (batch) {
          const committing: ApplyBatch = { ...batch, phase: "committing" };
          applying.current = committing;
          setApplyBatch(committing);
          setHeldPin(batch.snapshotId);
          setAnnouncement("Updated to snapshot " + batch.snapshotId + ".");
        }
        setState({ status: "ready", registry, data });
        if ("value" in data && !selected.snapshot && !heldPin) setHeldPin(data.value.snapshotId);
        else if (data.kind === "health" && url.pathname === "/" && document.visibilityState === "visible") {
          // Health is already useful. Wait for implicit pin stabilization, then
          // read one optional activity page under this reader's cancellation fence.
          const scope = overviewActivitySelection({ ...selected, snapshot: data.value.snapshotId });
          void request(parsed.base, "activity", portfolioParameters(scope), controller.signal)
            .then((body) => {
              if (controller.signal.aborted || document.visibilityState !== "visible") return;
              const value = activity(body, scope);
              if (
                (
                  [
                    "snapshotId",
                    "revision",
                    "generatedAt",
                    "metricDefinitionVersion",
                    "computationVersion",
                    "policyVersion",
                  ] as const
                ).some((key) => value[key] !== data.value[key])
              )
                throw new ReadFailure(502, "overview_activity_metadata_mismatch");
              setOverviewActivity({ status: "ready", value });
            })
            .catch(() => {
              if (!controller.signal.aborted && document.visibilityState === "visible")
                setOverviewActivity({ status: "unavailable" });
            });
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted && generation === readGeneration.current && urlRef.current === url) {
          cancelApplication(false);
          setOverviewActivity({ status: "loading" });
          setChecking(false);
          setState({
            status: "error",
            error: error instanceof ReadFailure ? error : new ReadFailure(503, "public_read_unavailable"),
          });
        }
      });
    return () => controller.abort();
  }, [parsed, readPin, nonce, selected, url.pathname, cancelApplication]);
  useEffect(() => {
    if (state.status !== "loading" && focusOnLoad.current) {
      if (!selected.proof) heading.current?.focus();
      focusOnLoad.current = false;
    }
  }, [state, selected.proof]);
  useEffect(() => {
    // Removing a focused contributor need not dispatch a bubbling blur event.
    // Keep surviving focus intact, but release a hold whose node is gone.
    if (focusInside && !region.current?.contains(document.activeElement)) setFocusInside(false);
  }, [state, focusInside]);
  useEffect(() => {
    if (state.status !== "ready") return;
    // Error controls stay stable while Retry receives focus and activates.
    // Release their retained layout after a verified read, preserving real focus.
    const focused = document.activeElement;
    if (!applyControl.current?.contains(focused))
      setApplyFocusLocation((current) => (current === url ? null : current));
    if (!updatesRegion.current?.contains(focused))
      setUpdatesFocusLocation((current) => (current === url ? null : current));
  }, [state.status, url]);
  const data = state.status === "ready" ? state.data : null;
  const meta = data && "value" in data ? data.value : null;
  const staticOverview = data?.kind === "health" || data?.kind === "overview";
  const previousSnapshot = lastVerified.current?.location === url ? lastVerified.current : null;
  const pending = meta && !selected.snapshot && meta.head.snapshotId !== meta.snapshotId ? meta.head.snapshotId : null;
  // Retain the actual focused control and its section independently. Moving
  // from Apply to Follow during a read must not remove the destination.
  const retainApplyControl = applyFocusLocation === url;
  const retainUpdates = updatesFocusLocation === url;
  const activeBatch = applyBatch?.location === url ? applyBatch : null;
  const completion = lastApplication.current;
  const coolingDown =
    completion?.location === url && performance.now() < completion.completedAt + applicationIntervalMs;
  const currentRead =
    verifiedRead.current?.location === url &&
    verifiedRead.current.generation === readGeneration.current &&
    verifiedRead.current.snapshotId === meta?.snapshotId &&
    !checking;
  const applyUnavailable = !pending || Boolean(selected.proof) || !currentRead || Boolean(activeBatch) || coolingDown;

  useLayoutEffect(() => {
    const batch = applying.current;
    if (
      !batch ||
      batch.phase !== "committing" ||
      batch !== applyBatch ||
      batch.location !== url ||
      state.status !== "ready" ||
      !("value" in state.data) ||
      state.data.value.snapshotId !== batch.snapshotId ||
      announcement !== "Updated to snapshot " + batch.snapshotId + "." ||
      verifiedRead.current?.generation !== readGeneration.current ||
      document.visibilityState !== "visible"
    )
      return;
    // This runs after the matching ready projection and summary reach the DOM.
    lastApplication.current = { location: url, completedAt: performance.now() };
    applying.current = null;
    setApplyBatch(null);
    setApplicationWake((value) => value + 1);
  }, [applyBatch, state, url, announcement]);

  useEffect(() => {
    const last = lastApplication.current;
    if (!currentRead || document.visibilityState !== "visible" || last?.location !== url) return;
    const remaining = last.completedAt + applicationIntervalMs - performance.now();
    if (remaining <= 0) return;
    const timer = setTimeout(() => {
      if (applicationTimer.current === timer) applicationTimer.current = null;
      setApplicationWake((value) => value + 1);
    }, remaining);
    applicationTimer.current = timer;
    return () => {
      clearTimeout(timer);
      if (applicationTimer.current === timer) applicationTimer.current = null;
    };
  }, [url, currentRead, applicationWake, nonce]);

  const apply = useCallback(() => {
    const last = lastApplication.current;
    if (
      !pending ||
      selected.proof ||
      selected.snapshot ||
      state.status !== "ready" ||
      checking ||
      applying.current ||
      verifiedRead.current?.location !== url ||
      verifiedRead.current.generation !== readGeneration.current ||
      verifiedRead.current.snapshotId !== meta?.snapshotId ||
      document.visibilityState !== "visible" ||
      (last?.location === url && performance.now() < last.completedAt + applicationIntervalMs)
    )
      return;
    const batch: ApplyBatch = {
      sequence: ++applicationSequence.current,
      location: url,
      snapshotId: pending,
      phase: "reading",
    };
    active.current?.abort();
    activeExport.current?.abort();
    readGeneration.current += 1;
    verifiedRead.current = null;
    applying.current = batch;
    setApplyBatch(batch);
    setRequestedPin({ location: url, pin: pending });
    setOverviewActivity({ status: "loading" });
    setState({ status: "loading" });
    setAnnouncement("");
  }, [pending, selected.proof, selected.snapshot, state.status, checking, url, meta?.snapshotId]);

  useEffect(() => {
    if (
      pending &&
      !selected.proof &&
      follow &&
      !reduced &&
      !pointerInside &&
      !focusInside &&
      !region.current?.contains(document.activeElement) &&
      document.visibilityState === "visible"
    )
      apply();
  }, [pending, selected.proof, follow, reduced, pointerInside, focusInside, apply, applicationWake]);
  const pinned = { ...selected, snapshot: meta?.snapshotId ?? selected.snapshot };
  const link = (
    path: string,
    text: string,
    override: { snapshot?: string | null; cursor?: string | null; metric?: string } = {},
    current = false,
  ) => (
    <a data-api-nav href={uiHref(path, pinned, override)} aria-current={current ? "page" : undefined}>
      {text}
    </a>
  );
  const closeProof = useCallback(() => {
    if (history.state?.apiProofDrawer === true) history.back();
    else {
      cancelApplication();
      history.replaceState(null, "", withoutProof(urlRef.current));
      setUrl({ pathname: location.pathname, search: location.search });
    }
  }, [cancelApplication]);
  const download = async (format: "json" | "csv") => {
    activeExport.current?.abort();
    const controller = new AbortController();
    activeExport.current = controller;
    try {
      if (state.status !== "ready") throw new ReadFailure(503, "export_unavailable");
      const blob = await exportPage(
        parsed.base,
        pinned,
        format,
        controller.signal,
        registryMetric(state.registry, pinned.metric),
      );
      if (controller.signal.aborted || activeExport.current !== controller) return;
      const href = URL.createObjectURL(blob),
        anchor = document.createElement("a");
      anchor.href = href;
      anchor.download = `contributions-${meta?.snapshotId ?? "selected"}.${format}`;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(href), 1000);
      refresh();
    } catch (error) {
      if (!controller.signal.aborted) {
        cancelApplication(false);
        setOverviewActivity({ status: "loading" });
        setState({
          status: "error",
          error: error instanceof ReadFailure ? error : new ReadFailure(503, "export_unavailable"),
        });
      }
    }
  };
  // After a verified read the ordinary failure below also names the last verified snapshot.
  const missing = state.status === "error" && !previousSnapshot && liveDataMissing(state.error) ? state.error : null;
  const restartPage = state.status === "error" && selected.cursor !== null && pageLinkInvalid(state.error);
  const restartPin = selected.snapshot ?? previousSnapshot?.snapshotId;
  const header = <SiteHeader path={url.pathname} startHref={startHref} link={link} theme={theme} onTheme={setTheme} />;
  const catalogEntries = state.status === "ready" ? state.registry.metrics : [];
  if (parsed.error?.code === "unknown_page")
    return (
      <div className="remote-app">
        {header}
        <NotFound heading={heading} title={pageTitle(url.pathname)} path={url.pathname} link={link} />
        <SiteFooter link={link} />
      </div>
    );
  return (
    <div
      className="remote-app"
      onClick={(event) => {
        const target = (event.target as Element).closest<HTMLAnchorElement>(
          "a[data-api-nav], a[data-api-proof], a[data-window-entry]",
        );
        if (
          !target ||
          event.defaultPrevented ||
          event.button !== 0 ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey ||
          event.altKey
        )
          return;
        // The display and date-window entry have their own bounded page lifecycle.
        // Normal same-tab navigation tears down this reader and its requests first.
        if (target.hasAttribute("data-window-entry") || new URL(target.href).pathname === "/live") {
          preserveDisplayedPage();
          cancelApplication();
          return;
        }
        event.preventDefault();
        if (target.hasAttribute("data-api-proof")) {
          cancelApplication();
          proofOpener.current = target;
          // Only a reproducible URL and a drawer marker enter history, never API data.
          // Switching proofs replaces the open panel, rather than growing a hidden panel stack.
          if (selected.proof) history.replaceState(history.state, "", target.getAttribute("href")!);
          else {
            history.replaceState(null, "", uiHref(url.pathname, pinned, { cursor: selected.cursor }));
            history.pushState({ apiProofDrawer: true }, "", target.getAttribute("href")!);
          }
          setFollow(false);
          setUrl({ pathname: location.pathname, search: location.search });
        } else navigate(target.getAttribute("href")!);
      }}
    >
      {header}
      <main id="main" className="page">
        <header className="page-header">
          <p className="eyebrow">PUBLIC API READ</p>
          <h1 ref={heading} tabIndex={-1}>
            {title(url.pathname)}
          </h1>
          <p>Evidence-backed public reads. Unknown values and unavailable scopes remain explicit.</p>
        </header>
        {missing && (
          <section className="notice notice-info" role="alert">
            <h2>{failureTitle(missing)}</h2>
            <FailureDetail error={missing} />
            <button type="button" className="button" onClick={refresh}>
              Try again
            </button>
          </section>
        )}
        {(url.pathname === "/methodology" || url.pathname.startsWith("/methodology/")) && <ContributionPolicies />}
        {!parsed.error && <RequestedScope selected={selected} />}
        <Filters key={`${url.pathname}${url.search}`} selected={selected} path={url.pathname} navigate={navigate} />
        {!parsed.error && (isCatalogPath(url.pathname) || rankComparisonPath(url.pathname)) && (
          <details className="method" open={windowsOpen} onToggle={(event) => setWindowsOpen(event.currentTarget.open)}>
            <summary>Choose a published date window</summary>
            {windowsOpen && (
              <PublishedWindowPicker
                base={parsed.base}
                selected={selected}
                path={
                  isCatalogPath(url.pathname) ? `/leaderboards/${encodeURIComponent(selected.metric)}` : url.pathname
                }
                navigate={navigate}
              />
            )}
          </details>
        )}
        <label>
          Display timezone{" "}
          <select
            value={selected.timeZone ?? "UTC"}
            onChange={(event) => {
              const params = new URLSearchParams(url.search);
              if (event.target.value === "UTC") params.delete("tz");
              else params.set("tz", event.target.value);
              // A clock-label change keeps the actual displayed page, including its cursor/proof.
              if (meta && !params.has("snapshot")) params.set("snapshot", meta.snapshotId);
              navigate(`${url.pathname}?${params}`);
            }}
          >
            <TimeZoneOptions selected={selected.timeZone ?? "UTC"} />
          </select>
        </label>
        <p className="small">Display timezone changes clock labels. Date inputs and counting boundaries use UTC.</p>
        <div className="visually-hidden" role="status" aria-live="polite">
          {announcement}
        </div>
        <p>
          <button type="button" className="button button-ghost" onClick={refresh}>
            Recheck current publication controls
          </button>
          {checking && <span className="muted"> Rechecking…</span>}
        </p>
        {liveScope !== null && <CurrentFreshness value={liveState} />}
        {state.status === "loading" && <p role={activeBatch ? undefined : "status"}>Loading current public data…</p>}
        {state.status === "error" && !missing && (
          <section className="notice notice-error" role="alert">
            <h2>{state.error.disabledMetric ? "Measure disabled" : failureTitle(state.error)}</h2>
            {state.error.disabledMetric ? (
              <DisabledMetricPolicy value={state.error.disabledMetric} />
            ) : (
              <FailureDetail error={state.error} />
            )}
            {previousSnapshot && <LastVerifiedSnapshot value={previousSnapshot} />}
            <p>No fixture data or stored personal content is shown after this failure.</p>
            <div className="button-row">
              {restartPage ? (
                restartPin && link(url.pathname, "First page of this snapshot", { snapshot: restartPin, cursor: null })
              ) : (
                <button type="button" className="button" onClick={refresh}>
                  Retry this selection
                </button>
              )}
              {link(url.pathname, "Restart from the current publication", { snapshot: null, cursor: null })}
            </div>
          </section>
        )}
        {meta && <Meta value={meta} selected={selected} />}
        {meta && (
          <SnapshotCoverage
            key={meta.snapshotId}
            coverage={meta.coverage}
            snapshotId={meta.snapshotId}
            expanded={data?.kind === "health"}
            correctionHref={uiHref("/corrections", pinned)}
          />
        )}
        {(meta || retainUpdates) && (
          <section
            ref={updatesRegion}
            aria-label="Publication updates"
            className="update-control"
            onFocus={() => setUpdatesFocusLocation(url)}
            onBlur={(event) => {
              if (state.status === "error") return;
              if (!event.currentTarget.contains(event.relatedTarget as Node | null))
                setUpdatesFocusLocation((current) => (current === url ? null : current));
            }}
          >
            <p>
              {state.status === "loading"
                ? "Loading the selected publication."
                : state.status === "error"
                  ? "No current publication is available."
                  : selected.snapshot
                    ? `Pinned snapshot ${selected.snapshot}; current publication controls are still rechecked.`
                    : pending
                      ? `Update held: snapshot ${pending} is available.`
                      : "Showing the selected publication. Notices trigger a full read; publication controls are also rechecked every 20 seconds while visible."}
            </p>
            {(pending || retainApplyControl) && (
              <button
                ref={applyControl}
                type="button"
                className="button"
                aria-disabled={applyUnavailable}
                aria-describedby={pending && coolingDown ? "publication-apply-cooldown" : undefined}
                onFocus={() => setApplyFocusLocation(url)}
                onBlur={() => {
                  if (state.status !== "error") setApplyFocusLocation((current) => (current === url ? null : current));
                }}
                onClick={apply}
              >
                Apply new snapshot
              </button>
            )}
            {pending && coolingDown && (
              <p id="publication-apply-cooldown" className="small muted">
                Another snapshot is available. Apply will be ready shortly; each completed update has its own summary.
              </p>
            )}
            {!selected.snapshot && (
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={follow}
                  disabled={reduced}
                  onChange={(event) => setFollow(event.target.checked)}
                />
                Follow while not reading the evidence{reduced ? " (disabled for reduced motion)" : ""}
              </label>
            )}
          </section>
        )}
        <div
          ref={region}
          onPointerEnter={() => setPointerInside(true)}
          onPointerLeave={() => setPointerInside(false)}
          onFocus={() => setFocusInside(true)}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocusInside(false);
          }}
        >
          {staticOverview && url.pathname === "/" && state.status === "ready" && (
            <>
              <OverviewNavigation registry={state.registry} selected={pinned} />
              <FirstContributionsEntry selected={pinned} />
              {data?.kind === "health" && <OverviewAcceptedWork state={overviewActivity} selected={pinned} />}
            </>
          )}
          {data?.kind === "catalog" && state.status === "ready" && (
            <RegistryCatalog
              key={`${url.pathname}${url.search}`}
              registry={state.registry}
              selected={selected}
              path={url.pathname}
              navigate={navigate}
            />
          )}
          {data?.kind === "programs" && state.status === "ready" && (
            <Programs directory={data.directory} program={data.program} registry={state.registry} selected={selected} />
          )}
          {state.status === "directory" && (
            <Programs
              directory={state.data.directory}
              program={state.data.program}
              registry={null}
              selected={selected}
            />
          )}
          {data?.kind === "method" && state.status === "ready" && (
            <>
              <Methods metric={registryMetric(state.registry, data.metricId)} registry={state.registry} />
              <p>
                This method sheet describes the loaded registry definition. It does not assert an available snapshot or
                published policy for this scope.
              </p>
              {link(`/leaderboards/${data.metricId}`, "Check published board availability", { metric: data.metricId })}
            </>
          )}
          {data?.kind === "health" && url.pathname === "/" && import.meta.env.VITE_PUBLIC_CONTROLS_BASE && (
            <EditorialSpotlights
              controlsBase={import.meta.env.VITE_PUBLIC_CONTROLS_BASE}
              publicBase={parsed.base}
              organization="Pick-Your-AI"
              selected={selected}
            />
          )}
          {data?.kind === "health" && (
            <>
              <h2>{data.value.status === "recently_reconciled" ? "Recently reconciled" : "Stale or degraded"}</h2>
              <p>
                Service {data.value.serviceVersion}. Reconciliation does not establish live webhooks; webhook lag is
                unknown.
              </p>
              {data.value.sources.map((source, index) => (
                <section className="section" key={`${source.source}-${index}`}>
                  <h3>{source.source}</h3>
                  <p>
                    {source.state}; collection {source.collectionState}
                  </p>
                  <p>Last successful sync: {source.lastSuccessfulSync ?? "Unknown"}</p>
                  <p>Reconciled through: {source.reconciledThrough ?? "Unknown"}</p>
                </section>
              ))}
              {link("/leaderboards", "Browse published metric definitions")}
            </>
          )}
          {data?.kind === "board" && state.status === "ready" && (
            <>
              <h2>{data.value.metric.name}</h2>
              <p className="inline-list">
                <button
                  type="button"
                  className="button button-ghost"
                  onClick={() => {
                    void download("json");
                  }}
                >
                  Download current JSON page
                </button>
                <button
                  type="button"
                  className="button button-ghost"
                  onClick={() => {
                    void download("csv");
                  }}
                >
                  Download current CSV page
                </button>
              </p>
              {rankComparisonPath(url.pathname) && (
                <RankComparisonControls
                  key={`${url.pathname}${url.search}`}
                  value={data.value.comparison}
                  selected={pinned}
                  path={url.pathname}
                  navigate={navigate}
                />
              )}
              {url.pathname.startsWith("/methodology/") ? (
                <Methods metric={data.value.metric} registry={state.registry} meta={data.value} />
              ) : (
                <>
                  <p>
                    {data.value.ranking?.rank === false
                      ? "Descriptive values; no rank is assigned."
                      : data.value.ranking
                        ? `Approved ${data.value.ranking.direction} ordering. Ties retain the API’s dense ranks.`
                        : "No ranking policy is supplied."}
                  </p>
                  <BoardTable
                    key={uiHref(url.pathname, pinned, { cursor: selected.cursor })}
                    board={data.value}
                    selected={pinned}
                    path={url.pathname}
                    renderValue={(row) => (
                      <Value
                        result={row.result}
                        pending={row.pending}
                        diagnostic={data.value.diagnostics.find(
                          (item) => item.actorId === row.actorId && item.metricId === row.result.metricId,
                        )}
                      />
                    )}
                  />
                  {data.value.rows.length === 0 && (
                    <p>
                      No public rows are available in this selection. An empty page does not establish zero activity.
                    </p>
                  )}
                  {data.value.nextCursor && (
                    <p>
                      <a data-api-nav href={uiHref(url.pathname, pinned, { cursor: data.value.nextCursor })}>
                        Next cursor page
                      </a>
                    </p>
                  )}
                  <Methods metric={data.value.metric} registry={state.registry} meta={data.value} />
                </>
              )}
            </>
          )}
          {(data?.kind === "directory" ||
            data?.kind === "profile" ||
            data?.kind === "activity" ||
            data?.kind === "activity-bursts") && (
            <>
              <form
                className="remote-filters"
                aria-label="Contribution filters"
                onSubmit={(event) => {
                  event.preventDefault();
                  const input = new FormData(event.currentTarget);
                  const filtered = {
                    ...pinned,
                    category: String(input.get("category") ?? "") || null,
                    search: String(input.get("search") ?? "").trim() || null,
                  };
                  navigate(uiHref(url.pathname, filtered, { cursor: null }));
                }}
              >
                {data.kind === "directory" && (
                  <label>
                    Public username
                    <input name="search" type="search" maxLength={39} defaultValue={selected.search ?? ""} />
                  </label>
                )}
                <label>
                  Contribution category
                  <select name="category" defaultValue={selected.category ?? ""}>
                    <option value="">All published categories</option>
                    {catalogEntries.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                      </option>
                    ))}
                  </select>
                </label>
                <button className="button" type="submit">
                  Filter contributions
                </button>
              </form>
              <p>
                Observed and in-progress work is shown before acceptance when attributable public evidence is available.
                Category artifact counts can overlap and are not a personal score. Membership, mentions and assignment
                alone do not establish contributions.
              </p>
            </>
          )}
          {data?.kind === "activity" && <ActivityFeed value={data.value} selected={pinned} />}
          {data?.kind === "activity-detail" && <ActivityProofs value={data.value} selected={pinned} />}
          {data?.kind === "activity-bursts" && <CompactActivityFeed value={data.value} selected={pinned} />}
          {data?.kind === "activity-burst-detail" && <ActivityBurstGroups value={data.value} selected={pinned} />}
          {data?.kind === "directory" && (
            <>
              <p>
                {data.value.totalContributors} contributors with public evidence in this selection. Showing{" "}
                {data.value.contributors.length} on this page.
              </p>
              <ul className="directory">
                {data.value.contributors.map((item) => (
                  <li key={item.actorId}>
                    <h2>
                      <a data-api-nav href={uiHref(`/contributors/${encodeURIComponent(item.actorId)}`, pinned)}>
                        {name(item.actor, item.actorId)}
                      </a>
                    </h2>
                    <p>
                      Public GitHub identity: {item.actor.login ?? item.actorId}. Roles: {item.roles.join(", ")}
                    </p>
                    <CategoryCounts categories={item.categories} registry={catalogEntries} />
                  </li>
                ))}
              </ul>
              {data.value.contributors.length === 0 && (
                <p>No public contributors match this selection. This does not establish zero activity.</p>
              )}
              {data.value.nextCursor && (
                <nav aria-label="Contributor directory pages">
                  <a data-api-nav href={uiHref(url.pathname, pinned, { cursor: data.value.nextCursor })}>
                    Next contributors page
                  </a>
                </nav>
              )}
            </>
          )}
          {data?.kind === "profile" && (
            <>
              <h2>{name(data.value.actor, data.value.actorId)}</h2>
              <p>
                Stable actor {data.value.actorId}; account kind {data.value.actor.kind}; execution mode{" "}
                {data.value.actor.executionMode}.
              </p>
              {data.value.presentation && (
                <section aria-labelledby="contributor-presentation-title">
                  <h3 id="contributor-presentation-title">From this contributor</h3>
                  {data.value.presentation.bio && (
                    <p style={{ overflowWrap: "anywhere" }}>{data.value.presentation.bio}</p>
                  )}
                  {data.value.presentation.highlights.length > 0 && (
                    <>
                      <p>Contributor-provided links; these are not verified contribution evidence.</p>
                      <ul>
                        {data.value.presentation.highlights.map((url, index) => (
                          <li key={`${index}:${url}`}>
                            <a href={url} rel="noreferrer nofollow" style={{ overflowWrap: "anywhere" }}>
                              {url}
                            </a>
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                </section>
              )}
              <h3>Independent category artifact counts</h3>
              <CategoryCounts categories={data.value.categories} registry={catalogEntries} />
              <h3>Measure results</h3>
              <ul>
                {data.value.results.map((result) => (
                  <li key={result.metricId}>
                    {link(
                      `/leaderboards/${result.metricId}`,
                      catalogEntries.find((metric) => metric.id === result.metricId)?.name ?? result.metricId,
                      { snapshot: data.value.snapshotId, metric: result.metricId },
                    )}
                    :{" "}
                    <Value
                      result={result}
                      diagnostic={data.value.diagnostics.find(
                        (item) => item.actorId === data.value.actorId && item.metricId === result.metricId,
                      )}
                    />
                  </li>
                ))}
              </ul>
              <ContributorParticipation value={data.value.activitySummary} selected={pinned} metrics={catalogEntries} />
              <ContributorOrganizationHistory
                key={`history:${data.value.actorId}:${data.value.snapshotId}:${data.value.policyVersion}`}
                base={parsed.base}
                selected={selected}
                parent={data.value}
                actorId={data.value.actorId}
                metrics={catalogEntries}
              />
              <ContributorRecognition
                key={`recognition:${data.value.actorId}:${data.value.snapshotId}:${data.value.policyVersion}`}
                base={parsed.base}
                selected={selected}
                snapshotId={data.value.snapshotId}
                actorId={data.value.actorId}
                metricIds={data.value.results.map((result) => result.metricId)}
              />
              <h3>Participant roles</h3>
              <ul>
                {data.value.roleBreakdown.map((item) => (
                  <li key={item.role}>
                    {item.role}: {item.contributions}
                  </li>
                ))}
              </ul>
              <ProjectGroups
                key={JSON.stringify([
                  data.value.actorId,
                  data.value.snapshotId,
                  data.value.policyVersion,
                  portfolioParameters(pinned).toString(),
                  data.value.timeline.map((entry) => [entry.contribution.contributionId, entry.projectContext ?? null]),
                ])}
                evidence={data.value.timeline}
                selected={pinned}
              />
              <h3>Published evidence</h3>
              <p>
                {data.value.evidenceCount} public evidence records.{" "}
                {data.value.timelineTruncated
                  ? "More records are available on the next timeline page."
                  : "This is the last page in this selected timeline."}
              </p>
              {data.value.timeline.map((item) => (
                <section className="section" key={item.contribution.contributionId}>
                  <a
                    data-api-nav
                    href={uiHref(`/contributions/${encodeURIComponent(item.contribution.contributionId)}`, pinned)}
                  >
                    {item.contribution.contributionId}
                  </a>
                  <Receipt value={item} selected={pinned} />
                </section>
              ))}
              {data.value.nextCursor && (
                <nav aria-label="Contribution timeline pages">
                  <a data-api-nav href={uiHref(url.pathname, pinned, { cursor: data.value.nextCursor })}>
                    Next timeline page
                  </a>
                </nav>
              )}
            </>
          )}
          {data?.kind === "evidence" && <EvidenceProof value={data.value} selected={pinned} />}
          {(url.pathname === "/corrections" || data?.kind === "unavailable") && (
            <section className="notice notice-info">
              <h2>This capability is not available in this UI</h2>
              <p>
                The public read API does not supply this workflow. No correction or private request is submitted here.
              </p>
              {url.pathname === "/corrections" && (
                <>
                  <ControlsEntry />
                  <ContributionPolicies />
                  <p>
                    To report an error in a public result, use the{" "}
                    <a
                      href="https://github.com/Pick-Your-AI/pick-your-ai-leaderboard/issues/new?template=contribution_correction.yml"
                      rel="noreferrer"
                    >
                      public correction form on GitHub
                    </a>
                    . Reports there are public, so leave out private details.
                  </p>
                </>
              )}
            </section>
          )}
          {url.pathname === "/corrections" && <AnalyticsNotice />}
        </div>
      </main>
      {selected.proof && !parsed.error && (
        <EvidenceDrawer
          key={proofHref(url.pathname, pinned, selected.proof)}
          base={parsed.base}
          id={selected.proof}
          selected={pinned}
          recheck={nonce}
          onRecheck={refresh}
          boardIncludesProof={
            data?.kind === "board" ? data.value.rows.some((row) => row.evidenceIds.includes(selected.proof!)) : null
          }
          parentError={state.status === "error" ? state.error : null}
          onClose={closeProof}
          opener={proofOpener.current}
        />
      )}
      <SiteFooter link={link} />
    </div>
  );
}
