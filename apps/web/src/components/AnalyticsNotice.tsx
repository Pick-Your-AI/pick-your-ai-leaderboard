import React from "react";

/** Describes docs/analytics.md to readers. Keep both in step with lib/analytics.ts. */
export function AnalyticsNotice() {
  return (
    <section className="notice notice-info" aria-labelledby="analytics-title">
      <h2 id="analytics-title">Analytics on this site</h2>
      <p>
        Public pages load Google Analytics through Google Tag Manager to count page views. Google receives the page
        address without filters, searches, contributor names or evidence identifiers, the campaign tags of the link you
        followed, the address of the site that sent you here, and connection details such as your IP address and
        browser.
      </p>
      <p>
        Advertising features are off. Google Analytics sets cookies, except for visitors in the European Economic Area,
        the United Kingdom and Switzerland, where it runs without cookies. The account and admin pages load no
        analytics.
      </p>
    </section>
  );
}
