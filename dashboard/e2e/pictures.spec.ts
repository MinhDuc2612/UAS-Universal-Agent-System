import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { fakeComfy, fakeVoice, PNG } from '../../tests/fixtures/fake-comfy';
import { PictureStudio } from '../../src/control/chat/pictures';
import { newPass, PictureShare } from '../../src/control/chat/share';
import { E2E_KEY, E2E_ROOT, launchFixture } from './server';

const PORT = 4793;
const url = `http://127.0.0.1:${PORT}`;
const root = `${E2E_ROOT}-pictures`;
let stop: () => Promise<void>;
test.beforeAll(async () => {
  stop = await launchFixture(root, PORT, true);
});
test.afterAll(async () => {
  await stop();
  rmSync(root, { recursive: true, force: true });
});

test('pictures: off at first, then make, stop, see it big, and change it', async ({ page, request }) => {
  // UAS_PICTURE: a real picture, to look at the page with it.
  const picture = process.env['UAS_PICTURE'];
  const folder = fakeComfy(root, picture !== undefined ? readFileSync(picture) : PNG);
  const shot = async (name: string): Promise<void> => {
    if (process.env['UAS_SHOTS'] !== undefined)
      await page.screenshot({ path: join(process.env['UAS_SHOTS'], `${name}.png`) });
  };
  await page.goto(`${url}/#token=${E2E_KEY}`);
  const box = page.getByRole('combobox', { name: /Ask anything/ });
  await box.fill('/image a red fox in the snow');
  await box.press('Enter');
  await expect(page.getByRole('alert')).toHaveText('Turn on Pictures in Settings first.');

  const headers = { authorization: `Bearer ${E2E_KEY}` };
  const saved = await request.post(`${url}/api/v1/settings`, { headers, data: { pictures: { on: true, folder } } });
  expect(saved.ok()).toBe(true);
  await page.getByRole('navigation').getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: /Make pictures, voice and songs/ })).toBeChecked();
  await page.getByText('ComfyUI folder:').scrollIntoViewIfNeeded();
  await shot('settings');

  await page.getByRole('navigation').getByRole('button', { name: 'Chat', exact: true }).click();
  writeFileSync(join(folder, 'slow'), '');
  await box.fill('/image a red fox in the snow');
  await box.press('Enter');
  const log = page.getByRole('log');
  await expect(log.getByText('Loading the picture model…')).toBeVisible();
  await shot('making');
  await log.getByRole('button', { name: 'Stop' }).click();
  await expect(log.getByText('Stopped.')).toBeVisible();

  rmSync(join(folder, 'slow'));
  await box.fill('/image a red fox in the snow');
  await box.press('Enter');
  const made = log.getByRole('button', { name: 'Open the picture: a red fox in the snow' });
  await expect(made).toBeVisible();
  await expect(log.getByRole('button', { name: 'Better' })).toBeEnabled();
  await expect(log.getByText('Made by Qwen-Image on this computer')).toBeVisible();
  await shot('done');
  await made.click();
  await expect(page.getByRole('dialog').getByRole('img', { name: 'a red fox in the snow' })).toBeVisible();
  if (process.env['UAS_SHOTS'] !== undefined) await page.waitForTimeout(500);
  await shot('big');
  await page.keyboard.press('Escape');

  await log.getByRole('button', { name: 'Change' }).click();
  await shot('change');
  await log.getByRole('textbox', { name: /What must change/ }).fill('make the sky red');
  await page.keyboard.press('Enter');
  await expect(log.getByRole('button', { name: 'Open the picture: make the sky red' })).toBeVisible();
  // It is still there after a reload.
  await page.reload();
  await expect(log.getByRole('button', { name: /^Open the picture/ })).toHaveCount(2);
  expect(existsSync(join(root, 'home/pictures/chats'))).toBe(true);

  // The chosen model is asked twice. It answers with words, so ComfyUI makes it.
  const model = page.getByRole('combobox', { name: 'Choose a model' });
  await model.click();
  await page.getByRole('option', { name: /mock-e2e/ }).click();
  await box.fill('/image a cat');
  await box.press('Enter');
  await expect(log.getByRole('button', { name: 'Open the picture: a cat' })).toBeVisible();
  await expect(log.getByText('Made by Qwen-Image on this computer')).toHaveCount(3);
  // The user says that it can: one last try. The answer is clear, and there is no switch in the menu.
  const last = log.getByRole('button', { name: 'Try mock-e2e' });
  await shot('try');
  await last.click();
  await expect(log.getByText('I tried again. mock-e2e cannot make this picture.')).toBeVisible();
  await shot('still');
  // Now the model can do it: the last try finds that out.
  await box.fill('/image wide a gallery');
  await box.press('Enter');
  await expect(log.getByRole('button', { name: 'Open the picture: a gallery' })).toBeVisible();
  await last.last().click();
  await expect(log.getByText('Made by mock-e2e')).toBeVisible();
  await shot('by-model');
  await model.click();
  await expect(page.getByRole('option').getByRole('img', { name: 'Makes pictures' })).toBeVisible();
  if (process.env['UAS_SHOTS'] !== undefined) await page.waitForTimeout(500);
  await shot('menu');
  await page.keyboard.press('Escape');
  if (process.env['UAS_SHOTS'] !== undefined) {
    await page.setViewportSize({ width: 390, height: 844 });
    await shot('phone');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.evaluate(() => document.documentElement.classList.toggle('dark'));
    await shot('phone-dark');
    await model.click();
    await page.waitForTimeout(500);
    await shot('phone-dark-menu');
  }
});

test('a voice and a song get a player, also after a reload', async ({ page, request }) => {
  test.skip(process.platform === 'win32', 'only a Mac makes voices');
  const dir = join(root, 'sounds');
  const folder = fakeComfy(dir);
  fakeVoice(dir);
  const headers = { authorization: `Bearer ${E2E_KEY}` };
  const saved = await request.post(`${url}/api/v1/settings`, { headers, data: { pictures: { on: true, folder } } });
  expect(saved.ok()).toBe(true);
  await page.goto(`${url}/#token=${E2E_KEY}`);
  const box = page.getByRole('combobox', { name: /Ask anything/ });
  const log = page.getByRole('log');
  await box.fill('/voice Hello, I am UAS.');
  await box.press('Enter');
  const voice = log.getByLabel('Hello, I am UAS.');
  await expect(voice).toBeVisible();
  // The browser can really read the file.
  await expect.poll(() => voice.evaluate((a: HTMLAudioElement) => a.duration)).toBeGreaterThan(0.05);
  await box.fill('/song warm folk pop\n[Verse]\nRain on the window');
  await box.press('Enter');
  await expect(log.getByText('Song made by ACE-Step on this computer')).toBeVisible();
  await log.getByText('Lyrics').click();
  await expect(log.locator('.sound-lyrics').getByText('Rain on the window')).toBeVisible();
  if (process.env['UAS_SHOTS'] !== undefined) {
    await page.screenshot({ path: join(process.env['UAS_SHOTS'], 'sounds.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    await page.screenshot({ path: join(process.env['UAS_SHOTS'], 'sounds-phone.png') });
  }
  await page.reload();
  await expect(log.locator('audio')).toHaveCount(2);
});

test('another computer makes the picture, with its code', async ({ page, request }) => {
  const folder = fakeComfy(join(root, 'other'));
  const studio = new PictureStudio({
    dir: join(root, 'other/made'),
    settings: () => ({ on: true, folder }),
    freeBytes: async () => 20e9,
  });
  const pass = newPass();
  const share = new PictureShare({
    pass: () => pass,
    make: (...job) => studio.make(...job),
    address: () => '127.0.0.1',
    funnel: async () => undefined,
    port: 4794,
  });
  await share.check();
  const shot = async (name: string): Promise<void> => {
    if (process.env['UAS_SHOTS'] === undefined) return;
    await page.getByText('Another computer', { exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(process.env['UAS_SHOTS'], `${name}.png`) });
  };
  try {
    const headers = { authorization: `Bearer ${E2E_KEY}` };
    const mine = { pictures: { on: true, folder: fakeComfy(join(root, 'mine')) } };
    expect((await request.post(`${url}/api/v1/settings`, { headers, data: mine })).ok()).toBe(true);
    await page.goto(`${url}/#token=${E2E_KEY}`);
    await page.getByRole('navigation').getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByText('Another computer', { exact: true }).click();
    await shot('share-closed');
    // This computer shares.
    const mayUse = page.getByRole('checkbox', { name: /Let another computer make pictures/ });
    await mayUse.click();
    await expect(page.getByText(/Turn on Tailscale on this computer|Give this code only/)).toBeVisible();
    await shot('share-on');
    await mayUse.click();
    await expect(mayUse).not.toBeChecked();
    // This computer uses another one.
    const code = page.getByRole('textbox', { name: 'Code of the computer that makes them' });
    await code.fill('hello');
    await page.getByRole('button', { name: 'Use it' }).click();
    await expect(page.getByText('This is not a code from UAS. Copy all of it.')).toBeVisible();
    await code.fill(share.code!);
    await page.getByRole('button', { name: 'Use it' }).click();
    await expect(page.getByText('The computer 127.0.0.1 makes them.')).toBeVisible();
    if (process.env['UAS_SHOTS'] !== undefined)
      await page.screenshot({ path: join(process.env['UAS_SHOTS'], 'share-uses.png') });

    await page.getByRole('button', { name: 'New chat' }).click();
    const box = page.getByRole('combobox', { name: /Ask anything/ });
    await box.fill('/image a boat');
    await box.press('Enter');
    const log = page.getByRole('log');
    await expect(log.getByRole('button', { name: 'Open the picture: a boat' })).toBeVisible();
    await expect(log.getByText('Made on the other computer')).toBeVisible();
    expect(readFileSync(join(folder, 'seen.jsonl'), 'utf8')).toContain('a boat');
    share.close();
    await box.fill('/voice hello');
    await box.press('Enter');
    await expect(log.getByText('The other computer does not answer.')).toBeVisible();

    await page.getByRole('navigation').getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByText('The computer 127.0.0.1 makes them.').getByRole('button', { name: 'Remove' }).click();
    await expect(page.getByText('ComfyUI folder:')).toBeVisible();
  } finally {
    share.close();
    studio.close();
  }
});
