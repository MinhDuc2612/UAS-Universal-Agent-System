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

test('the phone scans the code, chats, and is out when the switch goes off', async ({ page, browser }) => {
  await page.goto('/#token=' + E2E_KEY);
  const settings = async (body?: unknown) =>
    (
      await page.request.fetch('/api/v1/settings', {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: `Bearer ${E2E_KEY}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { data: body }),
      })
    ).json();
  await page.getByRole('button', { name: 'Primary', exact: true }).click();
  await page.getByRole('dialog', { name: 'Primary' }).getByRole('button', { name: 'Settings', exact: true }).click();
  const box = page.getByRole('checkbox', { name: 'Use UAS on your phone' });
  await box.click();
  try {
    await expect(page.getByRole('img', { name: 'Phone', exact: true }).first()).toBeVisible();
    // Two ways in: the site and Tailscale, a code each.
    await expect(page.getByRole('img', { name: 'Phone', exact: true })).toHaveCount(2);
    await expect(box).toBeChecked();
    expect.soft(await page.evaluate(faults), 'Settings with the code').toEqual([]);
    // The site link is there too, and it carries the pass after the `#`.
    const after = (await settings()).phone;
    expect(after.relay).toContain('/r/');
    expect(after.relay).toContain('#phone=');

    const phone = await (
      await browser.newContext({ viewport: { width: 375, height: 800 }, hasTouch: true, isMobile: true })
    ).newPage();
    await phone.goto((await settings()).phone.link);
    await expect(phone.getByRole('status').first()).toHaveText(/Live/);
    // The icon on the home screen opens this address again.
    expect(phone.url()).toContain('#phone=');
    expect.soft(await phone.evaluate(faults), 'Chat on the phone').toEqual([]);
    await phone.getByRole('button', { name: 'Primary', exact: true }).click();
    await phone.getByRole('dialog', { name: 'Primary' }).getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(phone.getByRole('checkbox').first()).toBeVisible();
    await expect(phone.getByRole('checkbox', { name: 'Use UAS on your phone' })).toHaveCount(0);

    await box.click();
    await expect(box).not.toBeChecked();
    await settings({ phone: true }); // a new pass: the old phone stays out
    await phone.reload();
    await expect(phone.getByText(/This phone is not connected any more/)).toBeVisible();
    await phone.context().close();
  } finally {
    await settings({ phone: false });
  }
});
