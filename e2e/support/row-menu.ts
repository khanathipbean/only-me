import { expect, type Locator, type Page } from "@playwright/test";

/**
 * Opens a row's "⋮" menu and waits until it is really open.
 *
 * A plain click is not enough on a heavy page. The trigger is a client
 * component, so its `onClick` does nothing at all until React has hydrated —
 * and on `/settings/members`, which renders every account plus an audit log
 * of several hundred entries, that takes long enough for Playwright to get
 * there first. The click lands on a button nobody is listening to, and the
 * menu that never opened reads as a broken selector.
 *
 * This was hidden until the row's actions moved into the menu: the old test
 * asserted `toBeEnabled()` on a `ConfirmForm` button, which disables itself
 * until hydration, so it waited for the client without ever saying so.
 *
 * Retried rather than waited on, because there is no event to wait for —
 * hydration announces nothing. A second click simply closes and reopens a
 * menu that did open, so repeating it is safe.
 */
export async function openRowMenu(page: Page, trigger: Locator) {
  await expect(async () => {
    await trigger.click();
    await expect(page.getByRole("menu")).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
}
