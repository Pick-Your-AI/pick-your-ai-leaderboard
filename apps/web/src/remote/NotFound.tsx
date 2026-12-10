import React from "react";
import type { SiteLink } from "./SiteChrome.tsx";

export function NotFound({
  heading,
  title,
  path,
  link,
}: {
  heading: React.Ref<HTMLHeadingElement>;
  title: string;
  path: string;
  link: SiteLink;
}) {
  return (
    <main id="main" className="page">
      <header className="page-header">
        <h1 ref={heading} tabIndex={-1}>
          {title}
        </h1>
        {path === "/prototype" ? (
          <p>
            This address is the guide to a design prototype with invented data. You can{" "}
            <a href="/prototype?ui=prototype">open the synthetic prototype guide</a>.
          </p>
        ) : (
          <p>There is no page at this address. Check the link for a typing mistake.</p>
        )}
        <p>
          {link("/", "Go to the overview")} or {link("/leaderboards", "browse measures")}.
        </p>
      </header>
    </main>
  );
}
