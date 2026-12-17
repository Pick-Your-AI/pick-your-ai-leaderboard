import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// Colours come from the vendored Pick Your AI brand kit; the leaderboard layer only adds names.
const kit = readFileSync(new URL("../src/styles/brand/tokens.css", import.meta.url), "utf8");
const local = readFileSync(new URL("../src/styles/tokens.css", import.meta.url), "utf8");
const fonts = readFileSync(new URL("../src/styles/brand/fonts.css", import.meta.url), "utf8");

const SELECTORS = {
  dark: ":root.dark,",
  light: ":root.light,",
  systemLight: ':root:not(.dark):not([data-theme="dark"]) {',
} as const;

function block(css: string, selector: string): Record<string, string> {
  const start = css.indexOf(selector);
  assert.ok(start >= 0, `missing ${selector}`);
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  const tokens: Record<string, string> = {};
  for (const match of css.slice(open + 1, close).matchAll(/(--[\w-]+):\s*([^;]+);/g))
    tokens[match[1]!] = match[2]!.trim();
  return tokens;
}

function theme(name: "dark" | "light"): Record<string, string> {
  const colours = block(kit, SELECTORS[name]);
  const layer = block(local, ":root {");
  const resolved: Record<string, string> = { ...colours };
  for (const [key, value] of Object.entries(layer)) {
    const alias = /^var\((--[\w-]+)\)$/.exec(value);
    if (alias && colours[alias[1]!]) resolved[key] = colours[alias[1]!]!;
  }
  return resolved;
}

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255);
  const [r, g, b] = channels.map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)) as [
    number,
    number,
    number,
  ];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

const textTokens = [
  "--color-text",
  "--color-text-muted",
  "--color-link",
  "--state-observed",
  "--state-provisional",
  "--state-qualified",
  "--state-reviewed",
  "--state-excluded",
  "--state-not-measured",
  "--health-ok",
  "--health-warn",
  "--health-error",
];

for (const name of ["light", "dark"] as const) {
  test(`${name} theme text tokens meet WCAG AA 4.5:1 on every surface`, () => {
    const tokens = theme(name);
    for (const surface of ["--color-bg", "--color-surface", "--color-surface-sunken"]) {
      for (const text of textTokens) {
        assert.match(tokens[text] ?? "", /^#[0-9a-f]{6}$/, `${name}: ${text} resolves to a colour`);
        const ratio = contrast(tokens[text]!, tokens[surface]!);
        assert.ok(ratio >= 4.5, `${name}: ${text} on ${surface} is ${ratio.toFixed(2)}:1`);
      }
    }
    assert.ok(contrast(tokens["--color-on-brand"]!, tokens["--color-brand"]!) >= 4.5, `${name}: on-brand`);
    assert.ok(contrast(tokens["--color-on-accent"]!, tokens["--color-accent"]!) >= 4.5, `${name}: on-accent`);
    for (const surface of ["--color-bg", "--color-surface"]) {
      assert.ok(contrast(tokens["--color-focus"]!, tokens[surface]!) >= 3, `${name}: focus ring on ${surface}`);
      assert.ok(
        contrast(tokens["--color-border-strong"]!, tokens[surface]!) >= 3,
        `${name}: control border on ${surface}`,
      );
    }
  });
}

test("system light tokens match the explicit light theme", () => {
  assert.deepEqual(block(kit, SELECTORS.systemLight), block(kit, SELECTORS.light));
});

test("tokens pin a brand kit release", () => {
  assert.match(kit, /^\/\*! pick-your-ai-brand-kit v\d+\.\d+\.\d+ \| tokens\/tokens\.css \|/);
  assert.match(fonts, /^\/\*! pick-your-ai-brand-kit v\d+\.\d+\.\d+ \| fonts\/fonts\.css \|/);
});

test("styles load no remote stylesheets or fonts", () => {
  for (const css of [kit, local]) assert.doesNotMatch(css, /@import|url\(/, "tokens must not load styles or fonts");
  assert.doesNotMatch(fonts, /url\(\s*["']?(?:https?:)?\/\//, "fonts are self-hosted");
});
