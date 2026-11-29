import { expect, test } from "@playwright/test";

// Entscheidung vom 29.11.2026: Der Testserver-Knopf ist standardmäßig versteckt und erscheint nur nach `?testserver`.
test.beforeEach(async ({ page }) => {
  await page.route("**/api/auth/session", (route) =>
    route.fulfill({
      json: { authenticated: false, loginAvailable: true, developmentLoginAvailable: true, developmentSession: false },
    }),
  );
});

test("shows only the real OpenStreetMap sign-in by default", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#osm-sign-in")).toBeVisible();
  await expect(page.locator("#osm-dev-sign-in")).toHaveCount(0);
});

test("?testserver shows the test-server sign-in, keeps it after a reload and ?testserver=aus hides it again", async ({
  page,
}) => {
  await page.goto("/?testserver");
  await expect(page.locator("#osm-dev-sign-in")).toBeVisible();
  // Der Parameter verschwindet sofort aus der Adresse.
  expect(new URL(page.url()).search).toBe("");

  await page.reload();
  await expect(page.locator("#osm-dev-sign-in")).toBeVisible();

  await page.goto("/?testserver=aus");
  await expect(page.locator("#osm-sign-in")).toBeVisible();
  await expect(page.locator("#osm-dev-sign-in")).toHaveCount(0);
  expect(new URL(page.url()).search).toBe("");
});

test("the server switch still wins: without test-server login nothing appears even with ?testserver", async ({
  page,
}) => {
  await page.route("**/api/auth/session", (route) =>
    route.fulfill({
      json: { authenticated: false, loginAvailable: true, developmentLoginAvailable: false, developmentSession: false },
    }),
  );
  await page.goto("/?testserver");
  await expect(page.locator("#osm-sign-in")).toBeVisible();
  await expect(page.locator("#osm-dev-sign-in")).toHaveCount(0);
});
