import { expect, test } from "@playwright/test";
import { openRowMenu } from "./support/row-menu";
import { E2E_VIEWER_EMAIL, E2E_VIEWER_PASSWORD } from "./support/credentials";

/**
 * The tab exists so the record can be read. An entry written to a table
 * nobody opens answers nothing — which is why this is checked through the
 * page rather than only through the library.
 */
test("an administrator can see what was done to an account, and get back", async ({ page }) => {
  /* Three times the usual budget, because this one sets a password and
     hashing it is slow on purpose. On its own it takes about 22 seconds
     against a 30-second limit; inside the full suite, with the dev server
     compiling routes alongside it, it went over twice. A test that fails
     for want of seconds teaches nothing and hides the ones that fail for a
     reason. */
  test.slow();

  await page.goto("/members");

  // Two tabs, People first.
  const activityTab = page.getByRole("link", { name: "Account activity" });
  await expect(activityTab).toBeVisible();
  await expect(page.getByRole("link", { name: "People" })).toHaveAttribute("aria-current", "page");

  /* Something worth recording. Setting a password is the one account action
     always available — unlock only appears while somebody is locked.
     Set to the password the suite already uses, not a new one: the first
     version of this spec changed it and left it changed, and the rate-limit
     spec that signs in as this viewer afterwards went red for a reason that
     had nothing to do with the limit. Shared fixtures get put back. */
  async function setViewerPassword(value: string) {
    const row = page.getByRole("row").filter({ hasText: E2E_VIEWER_EMAIL });
    /* Through the row's own "⋮": Edit used to be a button of its own in the
       cell, and now sits in the menu beside Unlock and Delete, the way every
       other list on the site offers them. */
    await openRowMenu(page, row.getByRole("button", { name: /^Actions for/ }));
    await page.getByRole("menuitem", { name: "Edit" }).click();
    const dialog = page.locator("dialog[open]");
    await dialog.locator('input[name="password"]').fill(value);
    await dialog.getByRole("button", { name: "Set password" }).click();
    /* `test.slow()` above buys the *test* more time; this one assertion
       still had the default ten seconds, and it is the one waiting on the
       slow part — the hash, and then a re-render of a page that draws every
       account's every project membership as its own badge, on a fixture
       database that keeps the projects each run leaves behind. The toast
       does arrive. Waiting the default was the only thing wrong. */
    await expect(page.getByText(/password set/i)).toBeVisible({ timeout: 30_000 });
  }

  await setViewerPassword(E2E_VIEWER_PASSWORD);

  await page.getByRole("link", { name: "Account activity" }).click();
  /* `waitForURL`, not `toHaveURL`: this is a navigation, and the budget for
     one is the navigation timeout rather than the ten seconds an assertion
     gets. `test.slow()` above lengthens the test, not each expectation, so
     a cold route taking longer than ten seconds to compile went red here
     with nothing wrong. */
  await page.waitForURL(/tab=activity/);
  await expect(activityTab).toHaveAttribute("aria-current", "page");

  /* The newest entry says what happened, who did it and to whom. The actor's
     name is not asserted literally — whichever seed created the admin decides
     that, and a spec that pins it goes red for a reason that has nothing to do
     with the feature. What matters is that somebody is named rather than the
     "Deleted user" fallback. */
  const firstRow = page.getByRole("row").nth(1);
  await expect(firstRow).toContainText("Password set by an administrator");
  await expect(firstRow).toContainText("E2E Viewer");
  await expect(firstRow).not.toContainText("Deleted user");
  await expect(firstRow).not.toContainText("Deleted account");

  // And the way back works.
  await page.getByRole("link", { name: "People" }).click();
  await page.waitForURL(/\/members$/);
});

/**
 * The Projects column names the Projects.
 *
 * It printed the code — "prom-001" — which is how the system tells two apart
 * and not what anybody calls them. The code stays, on hover, because a name
 * is the one thing that is not guaranteed unique.
 */
test("names the Projects somebody is in, with the code on hover", async ({ page }) => {
  await page.goto("/members");

  const chip = page.getByTitle(/E2E-FIXTURE/).first();
  await expect(chip).toBeVisible();
  await expect(chip).toContainText("E2E Fixture");
  await expect(chip).not.toContainText("E2E-FIXTURE ·");
});
