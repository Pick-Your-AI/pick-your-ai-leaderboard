import { expect, test, type Page } from "@playwright/test";

async function openReceipt(page: Page, width: number) {
  await page.setViewportSize({ width, height: 800 });
  await page.goto("/contributors?ui=prototype&snapshot=syn-r42");
  const opener = page.getByRole("link", { name: /in scope for Aster .*Open fixture explanation/ });
  await opener.press("Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { level: 2 })).toBeFocused();
  return { opener, dialog };
}

test("reverse tab from Close stays inside a narrow contribution receipt", async ({ page }) => {
  const { opener, dialog } = await openReceipt(page, 360);
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "Close evidence panel" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.getByRole("link", { name: "Open as a full page" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();
});

test("an open receipt switches between desktop panel and mobile dialog at the layout breakpoint", async ({ page }) => {
  const { dialog } = await openReceipt(page, 1024);
  await expect(dialog).toHaveAttribute("aria-modal", "false");
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.locator(":focus")).toHaveCount(0);
  await page.setViewportSize({ width: 1023, height: 800 });
  await expect(dialog).toHaveAttribute("aria-modal", "true");
  await expect(dialog.getByRole("heading", { level: 2 })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.getByRole("link", { name: "Open as a full page" })).toBeFocused();
  await page.setViewportSize({ width: 1024, height: 800 });
  await expect(dialog).toHaveAttribute("aria-modal", "false");
  await page.keyboard.press("Tab");
  await expect(dialog.locator(":focus")).toHaveCount(0);
});
