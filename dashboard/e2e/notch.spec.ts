/** The notch page with real chats (Phase 7g Part 6). The window around it is Rust: `desktop/src/notch.rs`. */
import { expect, test } from '@playwright/test';
import { E2E_KEY } from './server';

const headers = { authorization: `Bearer ${E2E_KEY}` };

test('the notch shows work, answers a question, takes a quick one, and has no other page around it', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 420, height: 556 });
  await page.goto(`/notch#token=${E2E_KEY}`);
  const bar = page.getByRole('button', { name: /^UAS:/ });
  await expect(bar).toHaveAccessibleName(/Ready$/);
  await expect(page.getByRole('navigation')).toHaveCount(0);

  const { chat } = (await (await request.post('/api/v1/chats', { headers, data: { model: 'mock' } })).json()) as {
    chat: { id: string };
  };
  await request.post(`/api/v1/chats/${chat.id}/messages`, { headers, data: { text: 'edit notch.txt' } });
  await expect(bar).toContainText('edit notch.txt');
  await bar.click();
  await page
    .getByRole('group', { name: 'Change notch.txt?' })
    .getByRole('button', { name: 'Allow', exact: true })
    .click();
  await expect(page.getByRole('region', { name: 'Alerts' })).toContainText('edit notch.txt: done');
  // Idle again: the bar shows computer use and limits (the default), not the finished chat.
  await expect(bar).toHaveAccessibleName(/Ready$/);
  await expect(bar).not.toContainText('edit notch.txt');

  const box = page.getByRole('textbox', { name: 'Quick ask' });
  await request.post('/api/v1/settings', { headers, data: { defaultModel: null } });
  await box.fill('hello');
  await box.press('Enter');
  await expect(page.getByRole('alert')).toHaveText('No model is chosen. Pick one first.');
  await request.post('/api/v1/settings', { headers, data: { defaultModel: 'mock' } });
  await box.fill('are you there');
  await box.press('Enter');
  await expect(page.getByRole('region', { name: 'Quick ask' })).toContainText(/Echo from .*are you there/);
  await page.keyboard.press('Escape');
  await expect(box).toBeHidden();
  await request.delete(`/api/v1/chats/${chat.id}`, { headers });
  await request.post('/api/v1/settings', { headers, data: { defaultModel: null } });
});

test('the panel has its final width before the window grows, so it opens in one step', async ({ page }) => {
  await page.setViewportSize({ width: 280, height: 36 }); // the closed bar
  await page.goto(`/notch#token=${E2E_KEY}`);
  await page.getByRole('button', { name: /^UAS:/ }).click();
  await expect.poll(() => page.locator('.notch-panel').evaluate((e) => e.getBoundingClientRect().width)).toBe(420);
});

test('the notch is off until you turn it on in Settings', async ({ page, request }) => {
  await page.goto(`/#token=${E2E_KEY}`);
  await page.getByRole('navigation').getByRole('button', { name: 'Settings', exact: true }).click();
  const notch = page.getByRole('region', { name: 'Notch' });
  const show = notch.getByRole('checkbox', { name: 'Show the notch' });
  await expect(show).not.toBeChecked();
  await show.check();
  await notch.getByRole('checkbox', { name: 'Computer' }).uncheck();
  await expect
    .poll(async () => ((await (await request.get('/api/v1/settings', { headers })).json()) as { notch: object }).notch)
    .toMatchObject({ enabled: true, hotkey: 'CmdOrCtrl+Shift+Space', screen: 'primary' });
  const wrong = await request.post('/api/v1/settings', { headers, data: { notch: { hotkey: "x');alert(1)" } } });
  expect(wrong.status()).toBe(400);
  await show.uncheck();
});
