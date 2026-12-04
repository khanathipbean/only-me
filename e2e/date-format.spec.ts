import { expect, test } from "@playwright/test";

/**
 * Every date in this app reads day first, whoever is looking at it.
 *
 * A native `<input type="date">` renders its value in the *browser's* own
 * locale, and no attribute, style or script on the page can change that —
 * `lang` was proposed for exactly this and never adopted. So a reader whose
 * Chrome is set to American English saw `12/01/2026` on a field that every
 * other part of the app would print as `1 Dec 2026`, and had no way to tell
 * which number was the month.
 *
 * This browser is launched as American English on purpose. On a machine
 * whose own locale is already day-first — which is every machine this team
 * uses — the bug is invisible and so is the fix, which is why the first
 * attempt at it was "verified" against a screenshot that proved nothing.
 */
test.use({ locale: "en-US", launchOptions: { args: ["--lang=en-US"] } });

test("a date reads day first even to an American browser", async ({ page }) => {
  /* The browser really is the one the bug needs. If this ever stops being
     true the test below would pass on a day-first browser without testing
     anything, which is the trap this whole file exists to avoid. */
  expect(await page.evaluate(() => navigator.language)).toBe("en-US");

  await page.goto("/projects?search=E2E-FIXTURE");
  await page.getByRole("link", { name: "E2E Fixture" }).click();
  await page.waitForURL(/\/projects\/[^/]+$/);
  const projectId = page.url().split("/projects/")[1].split("/")[0];

  await page.goto(`/projects/${projectId}/runs`);
  await page.getByRole("button", { name: "+ New Run" }).click();
  const dialog = page.getByRole("dialog", { name: "New Test Run" });

  /* An unmistakable day: the first of December, which an American browser
     renders `12/01/2026` and a day-first one `01/12/2026`. A date whose day
     is past the twelfth would read the same either way and prove nothing. */
  await dialog.locator('input[name="startsOn"]').fill("2026-12-01");
  /* Out of the field: what someone is typing into stays as the browser drew
     it — those segments cannot be reached either, and a caret has to sit in
     the box it is editing. Reading is where the ambiguity did its damage. */
  await dialog.locator('input[name="name"]').click();

  await expect(dialog.getByText("01/12/2026")).toBeVisible();
  await expect(dialog.getByText("12/01/2026")).toHaveCount(0);

  /* And the form still submits the shape the server stores. */
  expect(await dialog.locator('input[name="startsOn"]').inputValue()).toBe("2026-12-01");

  /* Empty says which order it wants, rather than leaving it to the browser. */
  await expect(dialog.getByText("dd/mm/yyyy").first()).toBeVisible();
});
