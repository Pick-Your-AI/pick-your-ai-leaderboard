import React from "react";
import { BrandMark } from "../components/BrandMark.tsx";
import type { ThemePreference } from "../lib/theme.ts";

/** Renders an in-app link that carries the reader's current selection. */
export type SiteLink = (path: string, text: string, override?: object, current?: boolean) => React.ReactNode;

const navigation = [
  ["/", "Overview"],
  ["/leaderboards", "Measures"],
  ["/programs", "Programs"],
  ["/contributors", "Contributors"],
  ["/activity", "Activity"],
  ["/methodology", "Methodology"],
  ["/coverage", "Coverage"],
  ["/live", "Live"],
] as const;

export function SiteHeader({
  path: currentPath,
  startHref,
  link,
  theme,
  onTheme,
}: {
  path: string;
  startHref: string | null;
  link: SiteLink;
  theme: ThemePreference;
  onTheme: (theme: ThemePreference) => void;
}) {
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="app-header">
        <div className="header-inner">
          {startHref ? (
            <a data-window-entry href={startHref} className="wordmark">
              <BrandMark />
              Pick Your <span className="wordmark-accent">AI</span> Credits
            </a>
          ) : (
            <span className="wordmark">
              <BrandMark />
              Pick Your <span className="wordmark-accent">AI</span> Credits
            </span>
          )}
          <nav aria-label="Primary">
            <ul>
              {startHref && (
                <li>
                  <a data-window-entry href={startHref}>
                    Browse
                  </a>
                </li>
              )}
              {navigation.map(([path, label]) => (
                <li key={path}>
                  {link(path, label, {}, currentPath === path || (path !== "/" && currentPath.startsWith(`${path}/`)))}
                </li>
              ))}
            </ul>
          </nav>
          <label className="theme-toggle">
            Theme
            <select value={theme} onChange={(event) => onTheme(event.target.value as ThemePreference)}>
              <option value="system">System</option>
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </select>
          </label>
        </div>
      </header>
    </>
  );
}

export function SiteFooter({ link }: { link: SiteLink }) {
  return (
    <footer className="app-footer">
      <div className="footer-inner">
        <p>
          {link("/corrections", "Corrections and privacy")} · Anonymous public reading; no overall productivity score.
        </p>
        <p>
          <a href="/?ui=prototype">Open the explicitly synthetic design prototype</a>
        </p>
      </div>
    </footer>
  );
}
