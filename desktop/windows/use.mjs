/**
 * Uses the UAS app like a person: the first model, a chat that writes a file and runs commands, Stop, every page.
 * `try.ps1` starts it on a computer that is thrown away. It clicks in the window of the real app (WebView2),
 * and a small model server answers.
 *   node use.mjs <debug address> <picture folder>           the first start
 *   node use.mjs <debug address> <picture folder> again     after UAS was closed and opened
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '@playwright/test';

const [address, pictures, again] = process.argv.slice(2);
const FILE = 'ghi chú của bố.txt';
const TEXT = 'Xin chào từ Windows\n';
const LONG = 'sleep 4321';

/** What the model answers: a tool call for some words, else it repeats what it got last. */
function reply(messages) {
  const last = messages.at(-1);
  const text = typeof last.content === 'string' ? last.content : (last.content ?? []).map((c) => c.text ?? '').join('');
  const call = (name, args) => ({
    tool_calls: [
      { index: 0, id: `c${messages.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } },
    ],
  });
  if (last.role === 'tool') return { content: `RESULT ${text}` };
  if (text.includes('write the note')) return call('write', { path: FILE, content: TEXT });
  if (text.includes('read the note')) return call('bash', { command: `uname -s; cat "${FILE}"; git --version` });
  if (text.includes('work long')) return call('bash', { command: `echo start; ${LONG}` });
  return { content: `ECHO ${text}` };
}
const model = createServer(async (req, res) => {
  if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'demo' }] }));
  if (req.url !== '/v1/chat/completions') return res.writeHead(404).end('{}');
  let body = '';
  for await (const part of req.setEncoding('utf8')) body += part;
  const delta = reply(JSON.parse(body).messages);
  const finish_reason = delta.tool_calls ? 'tool_calls' : 'stop';
  res.setHeader('content-type', 'text/event-stream');
  res.end(`data: ${JSON.stringify({ model: 'demo', choices: [{ delta, finish_reason }] })}\n\ndata: [DONE]\n\n`);
}).listen(1234, '127.0.0.1');

// The window opens a little after the service starts.
let browser;
for (let i = 0; !browser; i++) {
  browser = await chromium.connectOverCDP(address).catch((error) => {
    if (i === 60) throw error;
  });
  if (!browser) await new Promise((r) => setTimeout(r, 1000));
}
const pages = () => browser.contexts().flatMap((c) => c.pages());
let page;
for (let i = 0; i < 60 && !page; i++) {
  page = pages().find((p) => p.url().startsWith('http://127.0.0.1:') && !p.url().includes('notch'));
  if (!page) await new Promise((r) => setTimeout(r, 500));
}
assert(page, `no page of UAS: ${pages().map((p) => p.url())}`);
page.setDefaultTimeout(20_000);
const wrong = [];
page.on('pageerror', (e) => wrong.push(e.message));
let shots = 0;
const look = async (name) => {
  await page.screenshot({ path: join(pictures, `${again ? 'again' : 'use'}-${++shots}-${name}.png`) });
  console.log('ok:', name);
};
const button = (name) => page.getByRole('button', { name, exact: true });
const box = page.getByRole('combobox', { name: /Ask anything/ });
const log = page.getByRole('log');
const send = async (text) => {
  await box.fill(text);
  await box.press('Enter');
};
const running = () => {
  const list =
    process.platform === 'win32'
      ? execFileSync('tasklist', ['/FI', 'IMAGENAME eq sleep.exe'], { encoding: 'utf8' })
      : execFileSync('ps', ['-axo', 'command'], { encoding: 'utf8' });
  return list.split('\n').some((l) => (process.platform === 'win32' ? l.startsWith('sleep.exe') : l.trim() === LONG));
};
const until = async (what, test) => {
  for (let i = 0; i < 60; i++) {
    if (test()) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.fail(what);
};

try {
  if (!again) {
    // A new user sees the chat at once, and adds a model from the menu there. A wrong address is told at once.
    await box.waitFor();
    await look('first');
    await page.getByRole('combobox', { name: 'Choose a model' }).click();
    await button('Add a model').click();
    await button('+ Add model').click();
    await page.getByLabel('Provider', { exact: true }).selectOption({ label: '+ New custom provider' });
    await page.getByLabel('Provider name').fill('My server');
    const at = page.getByLabel('OpenAI-compatible endpoint');
    await at.fill('http://127.0.0.1:1/v1');
    await button('Test & fetch models').click();
    await page.getByRole('alert').first().waitFor();
    await look('wrong-address');
    await at.fill('http://127.0.0.1:1234/v1');
    await button('Test & fetch models').click();
    await page.getByLabel('demo', { exact: true }).check();
    await page.getByLabel('Make the first added model my default').check();
    await look('add-model');
    await button('Add models').click();
    await page.getByText('Models saved for').waitFor();
    await page.getByRole('navigation', { name: 'Primary' }).getByRole('button', { name: 'Chat', exact: true }).click();

    await box.waitFor();
    await send('xin chào bố');
    await log.getByText('ECHO xin chào bố').waitFor();
    assert.equal(await page.getByText('No provider is on.').count(), 0);
    await look('chat');

    const file = join(homedir(), FILE);
    await send('write the note');
    await button('Allow').waitFor();
    assert(!existsSync(file), 'UAS wrote before the yes');
    await look('ask-file');
    await button('Allow').click();
    // Created first and written a moment later: wait for the text, not for the file.
    await until('no text in the file', () => existsSync(file) && readFileSync(file, 'utf8') === TEXT);

    await send('read the note');
    await button('Allow').click();
    await log
      .getByText(/RESULT .*Xin chào từ Windows/s)
      .first()
      .waitFor();
    await log
      .getByText(/git version/)
      .first()
      .waitFor();
    await look('command');

    await send('work long');
    await button('Allow').click();
    await until('the long command does not run', running);
    await button('Stop').click();
    await until('Stop left the long command running', () => !running());
    await look('stopped');
    await send('still there?');
    await log.getByText('ECHO still there?').waitFor();
  } else {
    await page.getByRole('navigation', { name: 'Primary' }).getByRole('button', { name: 'Chat', exact: true }).click();
    await box.waitFor();
    await page
      .getByRole('region', { name: 'Recents' })
      .getByRole('button', { name: /xin chào bố/ })
      .first()
      .click();
    await log.getByText('ECHO still there?').waitFor();
    await look('old-chat');
    const words = `hello again ${Date.now()}`; // try.ps1 comes here more than once
    await send(words);
    await log.getByText(`ECHO ${words}`).waitFor();
  }

  const nav = page.getByRole('navigation', { name: 'Primary' });
  for (const text of await nav.getByRole('button').allTextContents()) {
    const name = text.replace(/\d+$/, '').trim(); // `Status` can have a number: open questions
    if (!name) continue;
    await nav.getByRole('button', { name }).first().click();
    await page.waitForTimeout(700);
    await look(`page-${name}`);
    assert.equal(
      await page.getByRole('alert').count(),
      0,
      `${name}: ${await page.getByRole('alert').allTextContents()}`
    );
  }
  if (!again) {
    // The update that follows comes while a command still runs.
    await nav.getByRole('button', { name: 'Chat', exact: true }).click();
    await send('work long');
    await button('Allow').click();
    await until('the long command does not run', running);
  }
  assert.deepEqual(wrong, []);
  console.log('all good');
} catch (error) {
  await page.screenshot({ path: join(pictures, 'failed.png') }).catch(() => {});
  console.log(
    (
      await page
        .locator('body')
        .innerText()
        .catch(() => '')
    ).slice(0, 3000)
  );
  throw error;
} finally {
  model.close();
  model.closeAllConnections();
  await browser.close(); // only the connection: the app stays open
}
