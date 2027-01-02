import { test, expect, type Page } from "@playwright/test";

const production = "https://leaderboard.pickyour.ai";
const container = "https://www.googletagmanager.com/gtm.js?id=GTM-KCX6VT9Q";

// A request that escapes the stub below cannot resolve, so a test never reaches Google.
const unresolved = ["googletagmanager.com", "google-analytics.com", "google.com"].flatMap((host) => [
  `MAP ${host} ~NOTFOUND`,
  `MAP *.${host} ~NOTFOUND`,
]);
test.use({ launchOptions: { args: [`--host-resolver-rules=${unresolved.join(",")}`] } });

/** Serves the built site as the production host. Google's script is replaced, so nothing leaves the browser. */
async function serveAsProduction(page: Page, baseURL: string) {
  const google: string[] = [];
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => {
    if (/content security policy/i.test(message.text())) problems.push(message.text());
  });
  await page.route(/^https?:\/\/(?!127\.0\.0\.1)/, async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === production) {
      if (/^\/(?:api|controls)\//.test(url.pathname))
        return route.fulfill({ status: 503, json: { error: "public_read_unavailable" } });
      return route.fulfill({
        response: await route.fetch({ url: new URL(`${url.pathname}${url.search}`, baseURL).href }),
      });
    }
    if (/google/.test(url.hostname)) {
      google.push(url.href);
      return route.fulfill({ contentType: "text/javascript", body: "window.containerLoaded = true;" });
    }
    return route.abort();
  });
  return { google, problems };
}

const pushes = (page: Page) =>
  page.evaluate(() =>
    ((window as Window & { dataLayer?: object[] }).dataLayer ?? []).map((entry) => ({
      command: Object.prototype.toString.call(entry) === "[object Arguments]",
      keys: Object.keys(entry),
      value: JSON.parse(
        JSON.stringify(
          Array.from(entry as ArrayLike<unknown>).length ? Array.from(entry as ArrayLike<unknown>) : entry,
        ),
      ),
    })),
  );
const events = async (page: Page, name: string) => (await pushes(page)).filter((entry) => entry.value.event === name);

test("public pages load one container and report each page once without contributor data", async ({
  page,
  baseURL,
}) => {
  const { google, problems } = await serveAsProduction(page, baseURL!);
  await page.goto(`${production}/contributors/octocat?ui=api&search=Ada&utm_source=news#Ada`, {
    referer: "https://example.invalid/private?token=x",
  });
  await expect.poll(() => page.evaluate(() => "containerLoaded" in window)).toBe(true);
  expect(google).toEqual([container]);

  const landing = await pushes(page);
  expect(landing.slice(0, 3).map((entry) => [entry.command, entry.value[0], entry.value[1]])).toEqual([
    [true, "consent", "default"],
    [true, "consent", "default"],
    [true, "set", expect.objectContaining({ send_page_view: false })],
  ]);
  expect(landing[0]!.value[2]).toMatchObject({ analytics_storage: "denied", ad_storage: "denied" });
  expect(landing[0]!.value[2].region).toHaveLength(32);
  expect(landing[1]!.value[2]).toMatchObject({ analytics_storage: "granted", ad_storage: "denied" });
  const address = {
    page_location: `${production}/contributors/:id?utm_source=news`,
    page_referrer: "https://example.invalid",
  };
  expect(landing[3]!.value).toEqual({ page_title: "Contributor portfolio", ...address });
  expect(landing[4]!.value.event).toBe("gtm.js");
  expect(landing[5]!.value).toEqual({ event: "page_view", page_title: "Contributor portfolio", ...address });
  expect(landing).toHaveLength(6);

  await page.getByRole("contentinfo").getByRole("link", { name: "Corrections and privacy" }).click();
  await expect(page.getByRole("heading", { name: "Analytics on this site" })).toBeVisible();
  const views = await events(page, "page_view");
  expect(views).toHaveLength(2);
  expect(views[1]!.value).toEqual({
    event: "page_view",
    page_title: "Corrections and privacy",
    page_location: `${production}/corrections`,
    page_referrer: `${production}/contributors/:id`,
  });

  expect(JSON.stringify(await pushes(page))).not.toMatch(/octocat|Ada|token/);
  expect(google).toEqual([container]);
  expect(problems).toEqual([]);
});

test("the prototype, live board and window list each report one page view", async ({ page, baseURL }) => {
  const { problems } = await serveAsProduction(page, baseURL!);
  for (const [address, location] of [
    ["/live?ui=api", "/live"],
    ["/start", "/start"],
    ["/leaderboards?ui=prototype", "/leaderboards"],
  ]) {
    await page.goto(`${production}${address}`);
    await expect(page.locator(".startup-fallback")).toHaveCount(0);
    const views = await events(page, "page_view");
    expect(views.map((entry) => entry.value.page_location)).toEqual([`${production}${location}`]);
  }
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Contributors" }).click();
  await expect.poll(async () => (await events(page, "page_view")).length).toBe(2);
  expect(problems).toEqual([]);
});

for (const path of ["/account", "/admin"])
  test(`${path} loads nothing from Google and refuses its script`, async ({ page, baseURL }) => {
    const { google } = await serveAsProduction(page, baseURL!);
    await page.goto(`${production}${path}`);
    await expect(page.locator(".startup-fallback")).toHaveCount(0);
    expect(await pushes(page)).toEqual([]);
    const refused = await page.evaluate(
      (src) =>
        new Promise<boolean>((resolve) => {
          const script = document.createElement("script");
          script.src = src;
          script.onload = () => resolve(false);
          script.onerror = () => resolve(true);
          document.head.append(script);
        }),
      container,
    );
    expect(refused).toBe(true);
    expect(google).toEqual([]);
  });

test("a local or preview build loads no analytics", async ({ page }) => {
  const google: string[] = [];
  page.on("request", (request) => {
    if (/google/.test(new URL(request.url()).hostname)) google.push(request.url());
  });
  await page.goto("/?ui=prototype");
  await expect(page.getByRole("navigation", { name: "Primary", exact: true })).toBeVisible();
  expect(await pushes(page)).toEqual([]);
  expect(google).toEqual([]);
});
