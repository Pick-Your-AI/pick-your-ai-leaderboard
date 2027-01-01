# Analytics

Google Tag Manager is the only sender of Google Analytics 4 data on the public pages. [`apps/web/src/lib/analytics.ts`](../apps/web/src/lib/analytics.ts) loads it and holds the container ID. The container (`GTM-KCX6VT9Q`) is shared with `pickyour.ai` and `live.pickyour.ai` and has its own host allowlist.

## Rules

- **Production only.** Nothing loads unless the host is `leaderboard.pickyour.ai`.
- **Public pages only.** `/account` and `/admin` load nothing from Google and add a stricter content policy.
- **Consent defaults.** Advertising signals are denied everywhere. Analytics storage is denied in the EEA, the United Kingdom and Switzerland, and granted elsewhere. There is no consent banner. Global Privacy Control and Do Not Track are not checked.
- **No contributor data.** Contributor, contribution, project and activity item pages are reported by pattern, such as `/contributors/:id`, so Google Analytics cannot show which contributor was viewed. Unknown paths are reported as `/not-found`.
- **Clean addresses.** `page_location` is the origin and the reported path, plus `utm_*` tags. Filters, searches, snapshots, proof identifiers and the fragment are dropped. `page_referrer` is the reported path for this site, the origin only for others, and an empty string when there is none.
- **Every push sets every key**, because Tag Manager keeps old values.

## Event

`page_view` is the only event. It is sent once per page, when the path changes. Filters, snapshots and the proof drawer are not page views. It sets `page_location`, `page_referrer` and `page_title`, a fixed label for each kind of page. Searches are deliberately not counted, because the text can be a person's name. The synthetic prototype is reported under the same paths.

## Google Analytics settings

All enhanced measurement options must stay off for the data stream (`G-LPMWZSTHGK`). Otherwise Google counts route changes twice and records link addresses, which name contributors. Nothing in this repository can enforce that setting, or the property's data retention period.

Event-level data is kept for 14 months, the longest period a standard property offers. The aggregated standard reports are not limited by that setting. Decision `DEC-13` in the [decision register](GOVERNANCE.md#decision-register) records the terms.

## Checks

[`analytics.test.ts`](../apps/web/test/analytics.test.ts) covers the reported addresses. [`analytics.spec.ts`](../apps/web/browser/analytics.spec.ts) serves the built site as the production host with Google's script replaced, and checks the events and the content policy.
