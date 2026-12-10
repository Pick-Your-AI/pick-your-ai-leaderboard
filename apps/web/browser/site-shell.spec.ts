import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

test.use({ storageState: { cookies: [], origins: [] } });

/** The deployed static site has no service behind these paths: the host answers with an HTML 404. */
async function withoutServices(page: Page) {
  const requests: string[] = [];
  await page.route(/\/(?:api|controls)\//, (route) => {
    requests.push(new URL(route.request().url()).pathname);
    return route.fulfill({ status: 404, contentType: "text/html", body: "<h1>Not Found</h1>" });
  });
  return requests;
}

for (const path of [
  "/nope",
  "/nope/deep/",
  "/contributors/a/b",
  "/activity/nothing",
  "/leaderboards/pr_merged/extra",
  "/prototype",
]) {
  test(`${path} is a not-found page that reads no data`, async ({ page }) => {
    const requests = await withoutServices(page);
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1, name: "Page not found", exact: true })).toBeVisible();
    await expect(page).toHaveTitle("Page not found · Pick Your AI Credits");
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByRole("link", { name: "open the synthetic prototype guide" })).toHaveCount(
      path === "/prototype" ? 1 : 0,
    );
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    expect(requests).toEqual([]);
    await page.getByRole("link", { name: "Go to the overview", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Public contribution evidence" })).toBeVisible();
    await page.goBack();
    await expect(page.getByRole("heading", { level: 1, name: "Page not found", exact: true })).toBeVisible();
  });
}

for (const [path, heading] of [
  ["/leaderboards/", "Measures"],
  ["/coverage//", "Source coverage and health"],
  ["/contributors/?ui=api", "Contributor directory"],
  ["/start/", "Browse public contribution evidence"],
  ["/live/", "Pick Your AI Credits"],
] as const) {
  test(`${path} opens the same page as the address without the slash`, async ({ page }) => {
    await withoutServices(page);
    await page.goto(path);
    if (path === "/live/") await expect(page).toHaveTitle("Public live wall · Pick Your AI Credits");
    else await expect(page.getByRole("heading", { level: 1, name: heading, exact: true })).toBeVisible();
    const url = new URL(page.url());
    expect(url.pathname + url.search).toBe(path.replace(/\/+(?=\?|$)/, ""));
  });
}

test("an address that starts with two slashes stays on this site", async ({ page, baseURL }) => {
  await withoutServices(page);
  await page.goto(`${baseURL}//example.invalid/`);
  await expect(page.getByRole("heading", { level: 1, name: "Page not found", exact: true })).toBeVisible();
  expect(new URL(page.url()).origin).toBe(new URL(baseURL!).origin);
});

for (const path of ["/", "/leaderboards", "/programs", "/contributors", "/activity", "/methodology", "/coverage"]) {
  test(`${path} explains plainly that live data is not available yet`, async ({ page }) => {
    await withoutServices(page);
    await page.goto(path);
    const alert = page.getByRole("alert");
    await expect(alert.getByRole("heading", { name: "Live data isn’t available yet", exact: true })).toBeVisible();
    await expect(page.locator("body")).not.toContainText("http_404");
    await expect(page.getByRole("navigation", { name: "Primary" }).locator('[aria-current="page"]')).toHaveAttribute(
      "href",
      new RegExp(`^${path}\\?`),
    );
  });
}

for (const path of ["/start", "/live?mode=cycle&boards=pr_merged"]) {
  test(`${path} also explains missing live data without a raw status`, async ({ page }) => {
    await withoutServices(page);
    await page.goto(path);
    await expect(page.getByRole("alert")).toContainText("isn’t connected to its live contribution data yet");
    await expect(page.locator("body")).not.toContainText("http_404");
  });
}

for (const path of ["/account", "/admin"]) {
  test(`${path} offers no dead sign-in link when the account service is absent`, async ({ page }) => {
    const requests = await withoutServices(page);
    await page.goto(path);
    await expect(page.getByRole("heading", { name: "Sign-in isn’t available yet", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Sign in with GitHub" })).toHaveCount(0);
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    await page.unroute(/\/(?:api|controls)\//);
    await page.route("**/controls/session", (route) =>
      route.fulfill({ status: 401, contentType: "application/json", body: "{}" }),
    );
    await page.getByRole("button", { name: "Check again", exact: true }).click();
    await expect(page.getByRole("link", { name: "Sign in with GitHub", exact: true })).toBeVisible();
    expect(requests).toEqual(["/controls/session"]);
  });
}

test("a reader can leave the remembered prototype", async ({ page }) => {
  await withoutServices(page);
  await page.goto("/contributors?ui=prototype");
  const notice = page.getByRole("complementary", { name: "Synthetic data notice" });
  await page.getByRole("link", { name: "Leave the prototype", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Public contribution evidence" })).toBeVisible();
  await expect(notice).toHaveCount(0);
  await page.goto("/contributors");
  await expect(page.getByRole("heading", { level: 1, name: "Contributor directory" })).toBeVisible();
  await expect(notice).toHaveCount(0);
});
