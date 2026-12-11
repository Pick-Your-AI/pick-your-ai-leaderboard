import type { ReadFailure } from "./client.ts";

/**
 * A 404 without the API's JSON body means no public API answers at this address.
 * The API's own 404s always carry a JSON error code.
 */
export const liveDataMissing = (error: ReadFailure) => error.code === "http_404";

export function failureTitle(error: ReadFailure): string {
  if (liveDataMissing(error)) return "Live data isn’t available yet";
  if (error.status === 404) return "Public record unavailable";
  if (error.status === 410) return "Selection expired or revoked";
  if (error.status === 429) return "Requests temporarily limited";
  return "Public read unavailable";
}

/** Plain words for a visitor. Unknown stays unknown; nothing here implies a zero or a result. */
export function failureExplanation(error: ReadFailure): string {
  if (liveDataMissing(error))
    return "This site isn’t connected to its live contribution data yet, so there are no results to show. Please check back later.";
  if (error.status === 400 || error.status === 414)
    return "This link’s address or filters can’t be used. Check them, or start again from the overview.";
  if (error.status === 404) return "Nothing published matches this link.";
  if (error.status === 410) return "The published data behind this link has expired or been withdrawn.";
  if (error.status === 429) return "Wait before retrying this selection.";
  if (error.status === 409 || error.status === 502)
    return "The live data could not be verified, so it is not shown. Try again in a few minutes.";
  return "Live data could not be loaded. Try again in a few minutes.";
}

/** Controlled codes stay available for problem reports. A bare HTTP status helps nobody. */
export function failureCode(error: ReadFailure): string | null {
  return /^(?:export_)?http_\d+$/.test(error.code) ? null : error.code;
}
