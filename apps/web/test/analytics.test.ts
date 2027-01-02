import test from "node:test";
import assert from "node:assert/strict";
import { describePage, pageLocation, pageReferrer } from "../src/lib/analytics.ts";

const origin = "https://leaderboard.pickyour.ai";
const hash = "a".repeat(64);

test("pages that identify a person or an item are reported by pattern", () => {
  for (const [path, reported] of [
    ["/contributors/octocat", "/contributors/:id"],
    ["/contributors/octocat/", "/contributors/:id"],
    ["/contributions/PR_123", "/contributions/:id"],
    ["/projects/octocat%2Frepo", "/projects/:id"],
    [`/activity/${hash}`, "/activity/:id"],
    [`/activity/bursts/${hash}`, "/activity/:id"],
    ["/octocat@example.invalid", "/not-found"],
    ["/leaderboards/octocat@example.invalid", "/not-found"],
    ["/constructor", "/not-found"],
  ])
    assert.equal(describePage(path!).path, reported);
  for (const path of ["/", "/leaderboards", "/leaderboards/pr_merged", "/programs/builder-site", "/live"])
    assert.equal(describePage(path).path, path);
});

test("addresses keep only the reported path and campaign tags", () => {
  assert.equal(
    pageLocation(`${origin}/contributors/octocat?search=Ada&proof=x&utm_source=news&utm_other=y#Ada`),
    `${origin}/contributors/:id?utm_source=news`,
  );
  assert.equal(pageReferrer(`${origin}/contributors/octocat?search=Ada`, origin), `${origin}/contributors/:id`);
  assert.equal(pageReferrer("https://example.invalid/private?token=x", origin), "https://example.invalid");
  for (const raw of ["", "android-app://example", "not a url"]) assert.equal(pageReferrer(raw, origin), "");
});
