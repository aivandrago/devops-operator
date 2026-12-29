/**
 * The page's dropdown (dd(), packages/cli/ui/index.html) in browser tests: every list is drawn by the page, not a
 * native <select>, so page.selectOption and inputValue do not reach it. `sel` names the host (its data-* hook).
 */
type Page = import('playwright-core').Page;

/** Opens the dropdown at `sel` and picks the option with this value (what page.selectOption did). */
export async function ddPick(page: Page, sel: string, value: string, timeout?: number) {
  const host = page.locator(sel).first();
  await host.locator('.dd-btn').click();
  const list = await host.locator('.dd-btn').getAttribute('aria-controls');
  await page.locator(`#${list} [role=option][data-value="${value.replace(/["\\]/g, '\\$&')}"]`).click(timeout ? { timeout } : {});
  await host.locator('.dd-btn[aria-expanded=false]').waitFor({ timeout: 5000 }).catch(() => undefined); // several values: it stays open
}

/** The value of the dropdown at `sel` (what inputValue gave for a select). */
export const ddValue = (page: Page, sel: string) => page.locator(sel).first().evaluate((e) => (e as HTMLElement & { value: string }).value);

/** The text the dropdown at `sel` shows for its value (the selected option's text). */
export const ddText = async (page: Page, sel: string) => ((await page.locator(sel).first().locator('.dd-v').textContent()) ?? '').trim();
