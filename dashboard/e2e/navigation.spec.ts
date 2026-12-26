import { expect, test } from '@playwright/test';
import { E2E_KEY } from './server';

test('dashboard pages load without browser or API errors', async ({ page }) => {
  const errors: string[] = [];
  const isApi = (url: string): boolean => new URL(url).pathname.startsWith('/api/');
  const isFeed = (url: string): boolean => /^\/api\/v1\/(events|chats\/[^/]+\/stream)$/.test(new URL(url).pathname);
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('response', (response) => {
    if (isApi(response.url()) && response.status() >= 400) errors.push(response.status() + ' ' + response.url());
  });
  page.on('requestfailed', (request) => {
    const reason = request.failure()?.errorText;
    // Navigation closes the live event feed through its AbortController.
    const closesFeed = isFeed(request.url()) && reason === 'net::ERR_ABORTED';
    if (isApi(request.url()) && !closesFeed) errors.push(reason + ' ' + request.url());
  });

  const nav = page.getByRole('navigation', { name: 'Primary' });
  await page.goto('/#token=' + E2E_KEY);
  await expect(page.getByRole('status').first()).toHaveText(/Live/);
  await expect(page.getByRole('region', { name: 'Chat', exact: true })).toBeVisible();

  const main = page.getByRole('main');
  const heading = (name: string) => main.getByRole('heading', { name, exact: true });
  for (const [entry, tab, landmark] of [
    ['Models', undefined, main.getByRole('button', { name: 'Set active mock-e2e' })],
    ['Models', 'Routing', heading('Routing')],
    ['Models', 'Tuning', main.getByRole('region', { name: 'Benchmarks' })],
    ['Agents', undefined, heading('Saved agents')],
    ['Agents', 'Scheduled', heading('Scheduled')],
    ['Agents', 'Workflows', heading('Workflows')],
    ['Store', undefined, heading('Superpowers')],
    ['Status', 'Monitor', heading('Runs (live)')],
    ['Settings', undefined, heading('Default model')],
    ['Settings', 'Providers', heading('Providers')],
    ['Settings', 'Basics', heading('Default model')],
  ] as const) {
    await test.step(tab ?? entry, async () => {
      await nav.getByRole('button', { name: entry, exact: true }).click();
      if (tab === 'Routing') {
        await expect(page.getByRole('button', { name: tab, exact: true })).toBeHidden(); // for experts
        await page.getByRole('button', { name: 'Advanced' }).click();
      }
      if (tab !== undefined) {
        await page
          .getByRole('group', { name: entry, exact: true })
          .getByRole('button', { name: tab, exact: true })
          .click();
      }
      await expect(landmark).toBeVisible();
    });
  }

  expect(errors).toEqual([]);
});

test('closing the mobile navigation returns keyboard focus to its opener', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto('/#token=' + E2E_KEY);
  const menu = page.getByRole('button', { name: 'Primary', exact: true });
  await menu.click();
  await expect(page.getByRole('dialog', { name: 'Primary' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Primary' })).toBeHidden();
  await expect(menu).toBeFocused();
});

test('a failed list shows the error without a loading message', async ({ page }) => {
  await page.goto('/#token=' + E2E_KEY);
  await expect(page.getByRole('status').first()).toHaveText(/Live/);
  const nav = page.getByRole('navigation', { name: 'Primary' });
  const main = page.getByRole('main');

  for (const [entry, tab, endpoint, loading] of [
    ['Agents', undefined, 'agents', 'Loading…'],
    ['Agents', 'Workflows', 'workflows', 'Loading…'],
    ['Status', 'Monitor', 'runs', 'Loading runs…'],
    ['Settings', 'Providers', 'settings', 'Loading providers…'],
  ] as const) {
    await test.step(tab ?? entry, async () => {
      const url = '**/api/v1/' + endpoint;
      const failed = Promise.withResolvers<void>();
      await page.route(url, async (route) => {
        await failed.promise;
        await route.fulfill({ status: 503, json: { error: 'Temporarily unavailable' } });
      });
      const label = main.getByText(loading, { exact: true });
      try {
        await nav.getByRole('button', { name: entry, exact: true }).click();
        if (tab !== undefined) {
          await page.getByRole('group', { name: entry }).getByRole('button', { name: tab, exact: true }).click();
        }
        await expect(label).toBeVisible();
      } finally {
        failed.resolve();
      }
      await expect(main.getByText(/Temporarily unavailable/)).toBeVisible();
      expect.soft(await label.isVisible()).toBe(false);
      await page.unroute(url);
    });
  }
});

test('the selected model and a long chat name fit the mobile Arabic dashboard', async ({ page, request }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await page.addInitScript(() => {
    localStorage.setItem('uas-locale', 'ar');
    localStorage.setItem('uas-theme', 'dark');
  });
  const title = 'chat'.repeat(25);
  const model = 'model'.repeat(70);
  const headers = { authorization: 'Bearer ' + E2E_KEY };
  const created = await request.post('/api/v1/chats', { headers, data: { model } });
  expect(created.ok()).toBe(true);
  const { chat } = (await created.json()) as { chat: { id: string } };
  const renamed = await request.patch('/api/v1/chats/' + chat.id, { headers, data: { title } });
  expect(renamed.ok()).toBe(true);
  await page.route('**/api/v1/models', (route) =>
    route.fulfill({
      json: { models: [{ id: model, name: model, provider: 'mock', capabilities: {} }] },
    })
  );

  await page.goto('/#token=' + E2E_KEY + '&chat=' + chat.id);
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const select = page.getByRole('combobox', { name: 'اختر نموذجًا' });
  await expect(select).toHaveText(model);
  await select.click();
  const option = page.getByRole('option', { name: model, exact: true });
  await expect(option).toBeVisible();
  expect.soft(await option.evaluate((row) => row.scrollWidth <= row.clientWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'القائمة الرئيسية', exact: true }).click();
  const recent = page.getByRole('button', { name: title, exact: true, current: 'true' });
  await expect(recent).toBeVisible();
  expect(await recent.evaluate((row) => row.scrollWidth <= row.clientWidth)).toBe(true);
  await request.delete('/api/v1/chats/' + chat.id, { headers });
});

test('Settings scrolls only inside its own area, also with a very long model name', async ({ page }) => {
  const model = 'model-'.repeat(20);
  await page.route('**/api/v1/models', (route) =>
    route.fulfill({ json: { models: [{ id: model, name: model, provider: 'mock', capabilities: {} }] } })
  );
  await page.setViewportSize({ width: 1000, height: 600 });
  await page.goto('/#token=' + E2E_KEY);
  await page.getByRole('navigation').getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.locator('#general-model option')).toHaveCount(2);
  await page.getByText('Dark', { exact: true }).last().click(); // focus must not drag the whole page up
  const main = page.getByRole('main');
  expect.soft(await main.evaluate((m) => m.scrollWidth - m.clientWidth)).toBe(0);
  expect(await page.evaluate(() => [scrollY, document.documentElement.scrollHeight - innerHeight])).toEqual([0, 0]);
});
