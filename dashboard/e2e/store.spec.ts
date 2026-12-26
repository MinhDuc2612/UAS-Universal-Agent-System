import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { E2E_KEY, E2E_ROOT, launchFixture } from './server';

const SAMPLE = resolve(import.meta.dirname, '..', '..', 'tests', 'fixtures', 'formats', 'claude-plugin');

test('add a plugin from a folder, use it with no restart, turn it off, remove it', async ({ page }) => {
  const root = `${E2E_ROOT}-store`;
  const stop = await launchFixture(root, 4796, true);
  const url = 'http://127.0.0.1:4796';
  const skills = async (): Promise<string[]> => {
    const res = await page.request.get(`${url}/api/v1/capabilities?kind=skill`, {
      headers: { authorization: `Bearer ${E2E_KEY}` },
    });
    return ((await res.json()) as { capabilities: { id: string }[] }).capabilities.map((c) => c.id);
  };
  try {
    await page.goto(`${url}/#token=${E2E_KEY}`);
    await page.getByRole('navigation').getByRole('button', { name: 'Store' }).click();
    await expect(page.getByRole('heading', { name: 'Superpowers' })).toBeVisible();
    await page.getByRole('button', { name: 'Add from link or folder' }).click();
    await page.getByLabel('Paste a GitHub link or folder').fill(SAMPLE);
    await page.getByRole('button', { name: 'Check it' }).click();

    const card = page.getByRole('region', { name: 'tidy-tools' });
    await expect(card.getByText('Run commands on this computer').first()).toBeVisible();
    expect(await skills()).toEqual([]);
    await card.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByText('tidy-tools is added. You can use it now.')).toBeVisible();
    expect(await skills()).toEqual(['tidy-tools/skill/tidy']);
    const config = (): string => readFileSync(join(root, 'global', 'config.json'), 'utf8');
    // One pack: its server is on too.
    expect(JSON.parse(config()).mcp.servers.tidy.enabled).toBe(true);

    await page.getByRole('button', { name: 'Installed' }).click();
    const main = page.getByRole('switch', { name: 'On: tidy-tools' });
    await expect(main).toBeChecked();
    await main.click();
    await expect(main).not.toBeChecked();
    expect(await skills()).toEqual([]);
    expect(JSON.parse(config()).mcp.servers.tidy.enabled).toBe(false);

    await page.getByRole('button', { name: 'Remove: tidy-tools' }).click();
    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(page.getByText('tidy-tools is removed.')).toBeVisible();
    await expect(page.getByText('Nothing added yet.')).toBeVisible();
    expect(JSON.parse(config()).mcp.servers).toEqual({});
  } finally {
    await stop();
    if (existsSync(root)) rmSync(root, { recursive: true, force: true });
  }
});
