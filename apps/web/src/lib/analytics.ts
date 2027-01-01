/**
 * Google Tag Manager loader and page views for the public pages. Rules and events: docs/analytics.md.
 * Contributor logins, evidence and project identifiers, filters and searches never reach the data layer.
 */
const containerId = "GTM-KCX6VT9Q";
const productionHost = "leaderboard.pickyour.ai";

// The 27 EU states, Iceland, Liechtenstein, Norway, the United Kingdom and Switzerland.
const deniedRegions =
  "AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE IS LI NO GB CH".split(" ");

const fixedPages: Record<string, string> = {
  "/": "Overview",
  "/start": "Published windows",
  "/leaderboards": "Measures",
  "/programs": "Program directory",
  "/contributors": "Contributor directory",
  "/activity": "Public activity",
  "/activity/bursts": "Activity bursts",
  "/methodology": "Methodology",
  "/methodology/changes": "Policy changes",
  "/coverage": "Source coverage and health",
  "/health": "Source coverage and health",
  "/live": "Live board",
  "/corrections": "Corrections and privacy",
  "/prototype": "Prototype guide",
};

/** Reports a page by its route. A path that could identify a person or an item keeps only its pattern. */
export function describePage(pathname: string): { path: string; title: string } {
  const path = pathname.replace(/\/+$/, "") || "/";
  if (Object.hasOwn(fixedPages, path)) return { path, title: fixedPages[path]! };
  if (/^\/leaderboards\/[a-z0-9_]{1,80}$/.test(path)) return { path, title: "Contribution board" };
  if (/^\/methodology\/[a-z0-9_]{1,80}$/.test(path)) return { path, title: "Method definition" };
  if (/^\/programs\/[a-z0-9-]{1,64}$/.test(path)) return { path, title: "Program" };
  if (/^\/contributors\/[^/]+$/.test(path)) return { path: "/contributors/:id", title: "Contributor portfolio" };
  if (/^\/contributions\/[^/]+$/.test(path)) return { path: "/contributions/:id", title: "Contribution evidence" };
  if (/^\/projects\/[^/]+$/.test(path)) return { path: "/projects/:id", title: "Project" };
  if (/^\/activity\/(?:bursts\/)?[a-f0-9]{64}$/.test(path)) return { path: "/activity/:id", title: "Activity item" };
  return { path: "/not-found", title: "Page not found" };
}

/** Origin, reported path and campaign tags. Every other query value and the fragment are dropped. */
export function pageLocation(href: string): string {
  const url = new URL(href);
  const kept = new URLSearchParams(
    [...url.searchParams].filter(([key]) => /^utm_(?:source|medium|campaign|term|content|id)$/.test(key)),
  );
  return `${url.origin}${describePage(url.pathname).path}${kept.size ? `?${kept}` : ""}`;
}

/** The reported path for this site, the origin only for others, and an empty string when there is none. */
export function pageReferrer(raw: string, origin: string): string {
  try {
    const url = new URL(raw);
    if (!/^https?:$/.test(url.protocol)) return "";
    return url.origin === origin ? `${origin}${describePage(url.pathname).path}` : url.origin;
  } catch {
    return "";
  }
}

let dataLayer: unknown[] | null = null;
let page = { page_location: "", page_referrer: "", page_title: "" };
let reportedPath: string | null = null;

// Google's scripts recognize a command by its `arguments` object, so an array would be ignored.
function gtag(..._command: unknown[]): void {
  dataLayer?.push(arguments);
}

/** Without these defaults the GA4 script sends its own page view, and every hit carries the raw address and referrer. */
function setPage(referrer: string): void {
  page = {
    page_location: pageLocation(location.href),
    page_referrer: pageReferrer(referrer, location.origin),
    page_title: describePage(location.pathname).title,
  };
  gtag("set", { ...page, send_page_view: false });
}

/** Call once, on public pages only. Any other host, including previews and local builds, loads nothing. */
export function startAnalytics(): void {
  if (location.hostname !== productionHost || dataLayer) return;
  const view = window as Window & { dataLayer?: unknown[] };
  dataLayer = view.dataLayer ??= [];
  const advertising = { ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied" };
  gtag("consent", "default", { ...advertising, analytics_storage: "denied", region: deniedRegions });
  gtag("consent", "default", { ...advertising, analytics_storage: "granted" });
  setPage(document.referrer);
  dataLayer.push({ ...page });
  dataLayer.push({ "gtm.start": Date.now(), event: "gtm.js" });
  const script = document.createElement("script");
  script.async = true;
  script.src = `https://www.googletagmanager.com/gtm.js?id=${containerId}`;
  document.head.append(script);
  trackPage();
}

/** Sends one page view when the path changed. Filters, snapshots and the proof drawer are not page views. */
export function trackPage(): void {
  if (!dataLayer || location.pathname === reportedPath) return;
  if (reportedPath !== null) setPage(page.page_location);
  reportedPath = location.pathname;
  // Every push sets every key, because Tag Manager keeps a value until another push replaces it.
  dataLayer.push({ event: "page_view", ...page });
}

/**
 * The account and admin pages share the public document, whose policy allows Google's hosts. A second policy
 * can only restrict the first, so this keeps those pages to same-origin scripts and no images.
 */
export function restrictToOwnScripts(): void {
  const policy = document.createElement("meta");
  policy.httpEquiv = "Content-Security-Policy";
  policy.content = "script-src 'self'; img-src 'none'";
  document.head.append(policy);
}
