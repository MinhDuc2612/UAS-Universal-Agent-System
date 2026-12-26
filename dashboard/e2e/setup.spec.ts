import { rmSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { E2E_KEY, E2E_ROOT, launchFixture } from './server';

test('the first launch opens the chat, without a setup screen', async ({ page }) => {
  const root = E2E_ROOT + '-first';
  const stop = await launchFixture(root, 4797, false);
  try {
    await page.goto('http://127.0.0.1:4797/#token=' + E2E_KEY);
    await expect(page.getByRole('combobox', { name: /Ask anything/ })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Set up UAS' })).toBeHidden();
    await page.getByRole('combobox', { name: 'Choose a model' }).click();
    if (process.env['E2E_SHOT']) await page.screenshot({ path: process.env['E2E_SHOT'] });
    await page.getByRole('button', { name: 'Add a model' }).click();
    await expect(page.getByRole('button', { name: '+ Add model' })).toBeVisible();
  } finally {
    await stop();
    rmSync(root, { recursive: true, force: true });
  }
});
