import { expect, test } from "@playwright/test";

/**
 * The dropdown was pinned to exactly its trigger's width, which is fine on a
 * form field and wrong on a filter: those are about sixty pixels wide, so
 * "Critical" came out as "Critic / al" across two lines.
 *
 * Measured rather than eyeballed — a wrapped option is simply a taller one,
 * and nothing about the class list would have shown it.
 */
const SINGLE_LINE_MAX_HEIGHT = 34;

test("a short option in a narrow filter stays on one line", async ({ page }) => {
  const suffix = Date.now().toString().slice(-6);

  // A Module of its own to reach a Requirements list, where the narrowest
  // filters live. Nothing here depends on what another test left behind.
  await page.goto("/projects?search=E2E-FIXTURE");
  await page.getByRole("link", { name: "E2E Fixture" }).click();
  await page.waitForURL(/\/projects\/[^/]+$/);
  /* Through the Testing menu, which is where Test Cases lives now. Scoped
     to the project's own tab bar: the same words are a breadcrumb segment
     and a row link elsewhere on these pages, and a plain query matched all
     of them. */
  await page.getByRole("navigation", { name: "Project" })
    .getByRole("button", { name: "Testing" })
    .click();
  await page
    .getByRole("menu", { name: "Testing" })
    .getByRole("menuitem", { name: /^Test Cases/ })
    .click();
  await page.waitForURL(/\/modules/);

  await page.getByRole("button", { name: "+ New Module" }).click();
  // By placeholder, not by field name: every row's Edit dialog holds a field
  // with the same name, so `input[name="name"]` stops being unique the moment
  // the list has a row in it.
  await page
    .getByPlaceholder("One menu of the system under test, e.g. Dashboard")
    .fill(`Select spec ${suffix}`);
  await page.getByRole("button", { name: /add module/i }).click();

  /* Waits for the dialog to close before navigating, the same guard
     `row-layout.spec` already carries and for the same reason: the `goto`
     below races the server action and sometimes wins, cancelling it. The
     Module is then never created and the next step times out looking for a
     row that does not exist, which reads as a broken selector rather than as
     a lost submission. */
  await expect(page.locator("dialog[open]")).toHaveCount(0);

  // Filtered through the URL, not by hoping it landed on page one: the fixture
  // project keeps every Module each run leaves behind, and the list pages at
  // ten.
  await page.goto(`${page.url().split("?")[0]}?search=${suffix}`);
  const moduleRow = page.getByRole("row", { name: new RegExp(`Select spec ${suffix}`) });
  await moduleRow.getByRole("link").first().click();
  await page.waitForURL(/\/requirements/);

  // Priority: the trigger reads "All", so it is about sixty pixels wide while
  // its options run to "Critical".
  const trigger = page.getByRole("combobox", { name: "Priority" });
  await trigger.click();

  const options = page.getByRole("option");
  await expect(options.first()).toBeVisible();

  for (const option of await options.all()) {
    const box = (await option.boundingBox())!;
    expect.soft(box.height).toBeLessThanOrEqual(SINGLE_LINE_MAX_HEIGHT);
  }

  // And the popup is at least as wide as the field it belongs to. Measured on
  // the box the width is set on, not the <ul> scrolling inside it — that one
  // is narrower by the popup's own border.
  const popup = page.getByRole("listbox").locator("..");
  const popupBox = (await popup.boundingBox())!;
  const triggerBox = (await trigger.boundingBox())!;
  expect(popupBox.width).toBeGreaterThanOrEqual(triggerBox.width);
});

/**
 * A dropdown opened inside a short dialog used to be squeezed into whatever
 * room was left inside that dialog's own box, because the list is portalled
 * into the `<dialog>` and its height was clamped to it. A picker whose
 * filters match nothing is about two hundred pixels tall, so a two-option
 * Module list came out eighty pixels high with a scrollbar — the list was
 * smaller than its own contents for no reason the reader could see.
 *
 * The list is positioned by the dialog (its `backdrop-filter` makes it the
 * containing block) but is no longer bounded by it: the room it may take is
 * the window's.
 */
test("a dropdown in a short dialog is sized by the window, not by the dialog", async ({
  page,
}) => {
  await page.goto("/projects?search=E2E-FIXTURE");
  await page.getByRole("link", { name: "E2E Fixture" }).click();
  await page.waitForURL(/\/projects\/[^/]+$/);
  const projectId = page.url().split("/projects/")[1].split("/")[0];

  /* A plan of its own, so the picker it opens owes nothing to what another
     test left behind. */
  await page.goto(`/projects/${projectId}/plans`);
  await page.getByRole("button", { name: "+ New Test Plan" }).click();
  const newPlan = page.getByRole("dialog", { name: "New Test Plan" });
  await newPlan.getByLabel("Plan name").fill(`Dropdown ${Date.now().toString().slice(-6)}`);
  await newPlan.getByLabel("Phase").fill("Sprint 12");
  await newPlan.getByLabel("Objective").fill("Sizing a dropdown inside a short dialog");
  await newPlan.getByRole("button", { name: "Create plan" }).click();
  await page.waitForURL(new RegExp(`/projects/${projectId}/plans/[^/]+`));

  await page.getByRole("button", { name: "Add cases" }).click();
  const picker = page.getByRole("dialog", { name: "Add cases to this plan" });
  /* Nothing can match this, so the picker shrinks to its empty state —
     which is the whole point: the dialog is now too short to hold a list. */
  await picker.getByPlaceholder("Search case name").fill("zzz-no-such-case-zzz");
  await picker.getByPlaceholder("Search case name").press("Enter");
  await expect(page.getByText("No cases match these filters.")).toBeVisible();

  const trigger = picker.getByRole("combobox", { name: "Module" });
  await trigger.click();
  const popup = page.getByRole("listbox").locator("..");
  await expect(popup).toBeVisible();

  const dialogBox = (await picker.boundingBox())!;
  const triggerBox = (await trigger.boundingBox())!;
  const popupBox = (await popup.boundingBox())!;
  const roomBelow = dialogBox.y + dialogBox.height - (triggerBox.y + triggerBox.height);
  const roomAbove = triggerBox.y - dialogBox.y;

  /* Taller than either gap the dialog itself offers — so it cannot have been
     measured against the dialog. Fails on the old code, where the list was
     exactly one of those two gaps. */
  expect(popupBox.height).toBeGreaterThan(Math.max(roomBelow, roomAbove));
});
