/** Every page on a phone: nothing cut off, controls big enough for a thumb, and no zoom when you type. */
import { expect, test } from '@playwright/test';
import { E2E_KEY } from './server';

test.use({ viewport: { width: 375, height: 800 }, hasTouch: true, isMobile: true });

/** What a thumb or an eye would trip over, as short texts. A `::after` box counts: it takes the tap too. */
const faults = (): string[] => {
  const out: string[] = [];
  const name = (e: Element): string => `${e.tagName}.${e.className}: ${(e.textContent ?? '').slice(0, 30)}`;
  if (document.documentElement.scrollWidth > innerWidth) out.push('the page scrolls sideways');
  for (const e of document.querySelectorAll('.app :is(button, select, input, textarea, summary)')) {
    const box = e.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) continue;
    if (e.matches('input:is([type=checkbox], [type=radio])')) continue; // its label takes the tap
    const more = getComputedStyle(e, '::after');
    const extra = more.content === 'none' || more.position !== 'absolute' ? 0 : -2 * parseFloat(more.top);
    if (box.height + extra < 40) out.push(`small ${Math.round(box.height)}px ${name(e)}`);
    if (e.matches('select, input') && (box.left < 8 || box.right > innerWidth - 8)) out.push(`at the edge ${name(e)}`);
    if (e.matches('.send') && Math.abs(box.width - box.height) > 1) out.push(`oval ${name(e)}`);
    if (e.matches('select, input, textarea') && parseFloat(getComputedStyle(e).fontSize) < 16)
      out.push(`zooms ${name(e)}`);
  }
  for (const e of document.querySelectorAll('main .filters'))
    if (e.scrollHeight > e.clientHeight + 1) out.push(`overlaps ${name(e)}`);
  const title = document.querySelector('.topbar h1')!;
  for (const tabs of document.querySelectorAll('.topbar :is(.page-tabs, .filters)'))
    if (tabs.getBoundingClientRect().top < title.getBoundingClientRect().bottom)
      out.push('the tabs share a row with the title');
  return out;
};

test('every page fits a phone', async ({ page }) => {
  await page.goto('/#token=' + E2E_KEY);
  await expect(page.getByRole('status').first()).toHaveText(/Live/);
  expect.soft(await page.evaluate(faults), 'Chat').toEqual([]);
  for (const entry of ['Store', 'Agents', 'Models', 'Settings', 'Status']) {
    await page.getByRole('button', { name: 'Primary', exact: true }).click();
    const menu = page.getByRole('dialog', { name: 'Primary' });
    await menu.getByRole('button', { name: entry, exact: true }).click();
    await expect(menu).toBeHidden();
    await expect(page.getByRole('heading', { name: entry, level: 1 })).toBeVisible();
    const tabs = page.locator('.page-tabs > button:not([aria-expanded])');
    for (let i = 0; i < Math.max(1, await tabs.count()); i++) {
      if ((await tabs.count()) > 0) await tabs.nth(i).click();
      await expect(page.getByText(/^Loading/)).toHaveCount(0);
      expect.soft(await page.evaluate(faults), `${entry}, tab ${i + 1}`).toEqual([]);
    }
  }
});
