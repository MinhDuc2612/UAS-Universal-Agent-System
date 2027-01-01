import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { E2E_KEY, E2E_ROOT, launchFixture } from './server';

const PORT = 4794;
const url = `http://127.0.0.1:${PORT}`;
const root = `${E2E_ROOT}-chat`;
let stop: () => Promise<void>;
test.beforeAll(async () => {
  stop = await launchFixture(root, PORT, true);
});
test.afterAll(async () => {
  await stop();
  rmSync(root, { recursive: true, force: true });
});

test('the app opens in Chat: send, stream, approve an edit, keep and undo', async ({ page }) => {
  writeFileSync(join(root, 'note.txt'), 'old text\n');
  await page.goto(`${url}/#token=${E2E_KEY}`);
  const box = page.getByRole('combobox', { name: /Ask anything/ });
  await box.fill('hello there');
  await box.press('Enter');
  // Nothing is chosen for the user. The text stays in the box.
  await expect(page.getByRole('alert')).toHaveText('No model is chosen. Pick one first.');
  await expect(box).toHaveValue('hello there');
  await page.getByRole('combobox', { name: 'Choose a model' }).click();
  await page.getByRole('option', { name: 'mock-e2e', exact: true }).click();
  await expect(page.getByText('Next answers use mock-e2e.')).toBeVisible();
  await box.press('Enter');
  await expect(page.getByRole('log').getByText(/^Echo from \S+: hello there$/)).toBeVisible();

  await box.fill('edit note.txt');
  await box.press('Enter');
  const ask = page.getByRole('group', { name: 'Change note.txt?' });
  await expect(ask.getByText('+new text')).toBeVisible();
  expect(readFileSync(join(root, 'note.txt'), 'utf8')).toBe('old text\n');
  await ask.getByRole('button', { name: 'Allow', exact: true }).click();
  await expect(page.getByRole('log').getByText('The file is written.')).toBeVisible();
  expect(readFileSync(join(root, 'note.txt'), 'utf8')).toBe('new text\n');

  await page.getByRole('button', { name: 'Undo: note.txt' }).click();
  await expect(page.getByText('Put back: note.txt')).toBeVisible();
  expect(readFileSync(join(root, 'note.txt'), 'utf8')).toBe('old text\n');

  await box.fill('edit other.txt');
  await box.press('Enter');
  await page
    .getByRole('group', { name: 'Change other.txt?' })
    .getByRole('button', { name: 'Allow', exact: true })
    .click();
  await page.getByRole('button', { name: 'Keep: other.txt' }).click();
  await expect(page.getByRole('button', { name: 'Undo: other.txt' })).toBeHidden();
  expect(existsSync(join(root, 'other.txt'))).toBe(true);
});

test('a chat that another window started shows live; model switch; Cmd+K finds the Store', async ({
  page,
  request,
}) => {
  const headers = { authorization: `Bearer ${E2E_KEY}` };
  const made = await request.post(`${url}/api/v1/chats`, { headers, data: { model: 'mock' } });
  const { chat } = (await made.json()) as { chat: { id: string } };
  await page.goto(`${url}/#token=${E2E_KEY}`);
  await expect(page.getByRole('combobox', { name: /Ask anything/ })).toBeEnabled();
  await page.goto(`${url}/#chat=${chat.id}`);
  // As the terminal does it: over the API, while the page is open.
  await request.post(`${url}/api/v1/chats/${chat.id}/messages`, {
    headers,
    data: { text: 'slow words from the terminal' },
  });
  await expect(page.getByRole('log').getByText('slow words from the terminal', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible();
  await expect(page.getByRole('log').getByText(/^Echo from .*terminal$/)).toBeVisible();

  await page.getByRole('combobox', { name: 'Choose a model' }).click();
  await page.getByRole('option', { name: 'mock-e2e', exact: true }).click();
  await expect(page.getByText('Next answers use mock-e2e.')).toBeVisible();
  const box = page.getByRole('combobox', { name: /Ask anything/ });
  await box.fill('who are you');
  await box.press('Enter');
  await expect(page.getByRole('log').getByText('Echo from mock-e2e: who are you')).toBeVisible();

  await page.keyboard.press('ControlOrMeta+k');
  const find = page.getByRole('combobox', { name: 'Search everything' });
  await find.fill('store');
  await find.press('Enter');
  await expect(page.getByRole('heading', { level: 1, name: 'Store' })).toBeVisible();
});

test('several agents work at once: start them, see the board and the reports, open one', async ({ page, request }) => {
  const headers = { authorization: `Bearer ${E2E_KEY}` };
  const { chat } = (await (await request.post('/api/v1/chats', { headers, data: { model: 'mock' } })).json()) as {
    chat: { id: string };
  };
  await page.goto(`/#token=${E2E_KEY}&chat=${chat.id}`);
  const box = page.getByRole('combobox', { name: /Ask anything/ });
  await expect(box).toBeEnabled();
  await page.locator('.composer').getByRole('button', { name: 'Add a file' }).click();
  await page.getByRole('button', { name: 'Run in parallel' }).click();
  const dialog = page.getByRole('dialog', { name: 'Run in parallel' });
  await dialog.getByRole('textbox', { name: 'What should they do?' }).fill('look at this folder');

  // Agents that change files need git, and the message says what to do.
  await dialog.getByRole('button', { name: 'Start' }).click();
  await expect(page.getByRole('alert')).toHaveText('Parallel changes need a git project. Type !git init first.');

  await page.locator('.composer').getByRole('button', { name: 'Add a file' }).click();
  await page.getByRole('button', { name: 'Run in parallel' }).click();
  await dialog.getByRole('textbox', { name: 'What should they do?' }).fill('look at this folder');
  await dialog.getByRole('combobox', { name: 'Team' }).selectOption('angles');
  await dialog.getByRole('button', { name: 'Start' }).click();
  await expect(page.getByText('Agents (3)')).toBeVisible();
  const log = page.getByRole('log');
  for (const role of ['Looks for bugs', 'Checks the safety', 'Keeps it simple'])
    await expect(log.getByText(`${role}: done`)).toBeVisible();

  await log.getByRole('button', { name: 'Open' }).first().click();
  await expect(log.getByText(/^You|Review this project/).first()).toBeVisible();
  await page.getByRole('button', { name: '← Back to the main chat' }).click();
  await expect(log.getByText('Keeps it simple: done')).toBeVisible();
  await request.delete(`/api/v1/chats/${chat.id}`, { headers });
});

test('agents work in copies of a git project; a merge puts one result into it, and Undo takes it back', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const root = `${E2E_ROOT}-git`;
  const stop = await launchFixture(root, 4796, true);
  try {
    const note = join(root, 'note.txt');
    writeFileSync(note, 'old text\n');
    writeFileSync(join(root, '.gitignore'), '*\n!note.txt\n'); // the test's own UAS files are here too
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: root }); // Git for Windows may write CRLF
    const url = 'http://127.0.0.1:4796';
    const headers = { authorization: `Bearer ${E2E_KEY}` };
    const { chat } = (await (
      await request.post(`${url}/api/v1/chats`, { headers, data: { model: 'mock' } })
    ).json()) as { chat: { id: string } };
    await page.goto(`${url}/#token=${E2E_KEY}&chat=${chat.id}`);
    await page.locator('.composer').getByRole('button', { name: 'Add a file' }).click();
    await page.getByRole('button', { name: 'Run in parallel' }).click();
    const dialog = page.getByRole('dialog', { name: 'Run in parallel' });
    await dialog.getByRole('textbox').first().fill('edit note.txt');
    await dialog.getByRole('spinbutton').fill('2');
    await dialog.getByRole('button', { name: 'Start' }).click();
    await expect(page.getByText('Judge: done')).toBeVisible({ timeout: 60_000 });
    expect(readFileSync(note, 'utf8')).toBe('old text\n'); // not in the project yet

    await page.getByRole('button', { name: 'Merge changes: Try 2' }).click();
    const card = page.getByRole('group', { name: 'Put 1 changed files into your project?' });
    await expect(card).toContainText('-old text');
    await card.getByRole('button', { name: 'Merge changes' }).click();
    await expect(page.getByText('Merged.').first()).toBeVisible();
    expect(readFileSync(note, 'utf8')).toBe('new text\n');

    await page.getByRole('button', { name: 'Undo: note.txt' }).click();
    await expect(page.getByText('Put back: note.txt')).toBeVisible();
    expect(readFileSync(note, 'utf8')).toBe('old text\n');
  } finally {
    await stop();
    rmSync(root, { recursive: true, force: true, maxRetries: 10 }); // Windows: git may still use it
  }
});

test('chat approvals and management actions lock when the connection drops', async ({ page, request }) => {
  const headers = { authorization: `Bearer ${E2E_KEY}` };
  const made = await request.post(`${url}/api/v1/chats`, { headers, data: { model: 'mock-e2e', mode: 'ask' } });
  expect(made.ok()).toBe(true);
  const { chat } = (await made.json()) as { chat: { id: string } };
  await page.goto(`${url}/#token=${E2E_KEY}&chat=${chat.id}`);
  const box = page.getByRole('combobox', { name: /Ask anything/ });
  await box.fill('edit offline.txt');
  await box.press('Enter');
  const allow = page
    .getByRole('group', { name: 'Change offline.txt?' })
    .getByRole('button', { name: 'Allow', exact: true });
  await expect(allow).toBeEnabled();
  const rename = page.getByRole('button', { name: 'Rename', exact: true });
  const pin = page.getByRole('button', { name: 'Pin', exact: true });
  const remove = page.getByRole('button', { name: 'Delete', exact: true });
  await remove.click();
  const dialog = page.getByRole('alertdialog', { name: 'Delete this chat?' });
  await expect(dialog.getByRole('button', { name: 'Yes' })).toBeEnabled();
  await page.route('**/health', (route) => route.abort('connectionfailed'));
  await expect(page.getByRole('status', { name: 'API disconnected' })).toBeVisible();

  for (const action of [allow, rename, pin, remove, dialog.getByRole('button', { name: 'Yes' })]) {
    expect.soft(await action.isDisabled()).toBe(true);
  }
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeEnabled();
});
