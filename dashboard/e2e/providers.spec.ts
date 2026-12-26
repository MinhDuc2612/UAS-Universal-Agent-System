import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { E2E_KEY, E2E_ROOT } from './server';

async function openSettings(page: Page, tab: 'Basics' | 'Providers'): Promise<void> {
  await page.goto(`/#token=${E2E_KEY}`);
  await expect(page.getByRole('status').first()).toHaveText(/Live/);
  await page.getByRole('navigation').getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('group', { name: 'Settings' }).getByRole('button', { name: tab, exact: true }).click();
}

/** Providers sit in one fold per company: open it the way a person does, unless it is open. */
async function openFold(page: Page, company: string): Promise<void> {
  const fold = page.locator('details.provider-fold', {
    has: page.getByRole('heading', { name: company, exact: true }),
  });
  if (!(await fold.evaluate((d) => (d as HTMLDetailsElement).open))) await fold.locator(':scope > summary').click();
}

test('disconnected settings keep live actions locked', async ({ page }) => {
  await openSettings(page, 'Providers');
  await openFold(page, 'Ollama');
  const download = page.getByRole('button', { name: 'Download', exact: true });
  const toggle = page.getByRole('switch', { name: 'Turn on Ollama (local)' });
  await expect(download).toBeEnabled();
  await expect(toggle).toBeEnabled();
  await page.route('**/health', (route) => route.abort('connectionfailed'));
  await expect(page.getByRole('status', { name: 'API disconnected' })).toBeVisible();
  await expect.soft(download).toBeDisabled();
  await expect.soft(toggle).toBeDisabled();

  await page.getByRole('group', { name: 'Settings' }).getByRole('button', { name: 'Basics', exact: true }).click();
  await expect.soft(page.getByRole('combobox', { name: 'Default model' })).toBeDisabled();
  await expect.soft(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await expect(page.getByRole('radio', { name: 'Dark', exact: true })).toBeEnabled();
});

test('providers: Ollama switch and download, plus official plan sign-in and sign-out', async ({ page }) => {
  await openSettings(page, 'Providers');
  for (const company of ['Anthropic', 'Ollama', 'Custom endpoints']) await openFold(page, company);
  await expect(page.getByText(/Anthropic's terms do not allow/)).toBeVisible();
  await page.getByRole('switch', { name: 'Turn on Ollama (local)' }).click();
  await expect(page.getByRole('switch', { name: 'Turn off Ollama (local)' })).toBeVisible();

  await page.getByRole('button', { name: 'Download', exact: true }).click();
  await expect(page.getByText('Downloaded qwen3:8b. It is ready in Ollama.')).toBeVisible();

  const plan = page.locator('.provider-setting').filter({ has: page.getByText('E2E plan', { exact: true }) });
  await plan.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(plan.getByText('E2E-CODE ·')).toBeVisible();
  await expect(plan.getByText('Signed in', { exact: true })).toBeVisible();
  await plan.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(plan.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
});

test('general: default model, spending limit and language are editable', async ({ page }) => {
  await openSettings(page, 'Basics');
  await page.getByRole('combobox', { name: 'Default model' }).selectOption('mock-e2e');
  await page.getByRole('textbox', { name: 'Spending limit per task (USD)' }).fill('1.25');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Saved.', { exact: true })).toBeVisible();
  const configured = JSON.parse(readFileSync(join(E2E_ROOT, 'global', 'config.json'), 'utf8')) as {
    defaultModel?: string;
    spendingLimit?: { perTaskUsd?: number };
  };
  expect(configured.defaultModel).toBe('mock-e2e');
  await expect
    .poll(
      () =>
        (
          JSON.parse(readFileSync(join(E2E_ROOT, 'global', 'config.json'), 'utf8')) as {
            spendingLimit?: { perTaskUsd?: number };
          }
        ).spendingLimit?.perTaskUsd
    )
    .toBe(1.25);
});
