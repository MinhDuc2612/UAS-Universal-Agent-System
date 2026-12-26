/**
 * Records the clip and the pictures of the landing page, and docs/screenshots, from the real UAS: the real service, the
 * real app, a real folder. Only the model is a script, so the clip is the same every time.
 *
 *   npm run compile && node site/record/record.mjs
 *
 * Needs ffmpeg and cwebp. It uses its own empty home folder and never touches ~/.uas.
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../..');
const media = join(here, '../media');
const shots = join(repo, 'docs/screenshots');
const { chromium } = createRequire(join(repo, 'dashboard/package.json'))('@playwright/test');
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

const RECIPES = {
  'pancakes.md': '# Pancakes (4 people)\n\n- 250 g flour\n- 500 ml milk\n- 3 eggs\n- 50 g butter\n',
  'tomato-soup.md': '# Tomato soup (4 people)\n\n- 1 kg tomatoes\n- 2 onions\n- 50 g butter\n- 200 ml cream\n',
  'egg-curry.md': '# Egg curry (4 people)\n\n- 8 eggs\n- 2 onions\n- 400 ml coconut milk\n- 300 g rice\n',
};
const LIST = `# Shopping list

- 1 kg tomatoes
- 4 onions
- 11 eggs
- 500 ml milk
- 200 ml cream
- 400 ml coconut milk
- 100 g butter
- 250 g flour
- 300 g rice
`;
const call = (name, input) => ({ name, input });
const steps = [
  [call('read', { path: 'pancakes.md' })],
  [call('read', { path: 'tomato-soup.md' })],
  [call('read', { path: 'egg-curry.md' })],
  [call('write', { path: 'shopping-list.md', content: LIST })],
  'Done. I added up the things that are in more than one recipe:\n\n- **Eggs:** 3 for the pancakes and 8 for the curry, so 11.\n- **Onions:** 2 and 2, so 4.\n- **Butter:** 50 g and 50 g, so 100 g.\n\nThe list is in `shopping-list.md`.',
];

const model = createServer(async (req, res) => {
  if (req.url.endsWith('/models')) return res.end(JSON.stringify({ data: [{ id: 'demo' }] }));
  // Provider health checks must not consume the first recipe.
  if (req.url !== '/v1/chat/completions') return res.end('{}');
  req.resume(); // the script does not depend on the question
  const step = steps.shift() ?? 'Done.';
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (delta, finish = null) =>
    res.write(
      `data: ${JSON.stringify({ id: 'x', model: 'demo', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
    );
  await pause(700);
  if (typeof step === 'string')
    for (const word of step.match(/\S+\s*/g)) {
      send({ content: word });
      await pause(38);
    }
  else
    send({
      tool_calls: step.map((c, index) => ({
        index,
        id: `c${steps.length}${index}`,
        type: 'function',
        function: { name: c.name, arguments: JSON.stringify(c.input) },
      })),
    });
  send({}, typeof step === 'string' ? 'stop' : 'tool_calls');
  res.end('data: [DONE]\n\n');
});
await new Promise((done) => model.listen(0, '127.0.0.1', done));

const temp = realpathSync(mkdtempSync(join(tmpdir(), 'uas-record-')));
const home = join(temp, 'home');
const work = join(temp, 'recipes');
mkdirSync(join(home, '.uas'), { recursive: true });
mkdirSync(work);
for (const [name, text] of Object.entries(RECIPES)) writeFileSync(join(work, name), text);
writeFileSync(join(home, '.uas/setup.json'), '{"done":true}');
writeFileSync(
  join(home, '.uas/config.json'),
  JSON.stringify({
    defaultModel: 'demo',
    providers: {
      demo: { enabled: true, name: 'Demo', baseUrl: `http://127.0.0.1:${model.address().port}/v1`, models: ['demo'] },
    },
    routes: [{ match: '/^demo$/', provider: 'demo' }],
  })
);
const KEY = 'record';
const port = 8931;
const uas = spawn(process.execPath, [join(repo, 'dist/src/control/cli/main.js'), 'serve', '--port', String(port)], {
  cwd: work,
  env: { ...process.env, HOME: home, UAS_API_KEY: KEY, NO_COLOR: '1' },
  stdio: 'inherit',
});
const url = `http://127.0.0.1:${port}`;
for (let i = 0; i < 100; i++)
  if (
    await fetch(`${url}/health`).then(
      (r) => r.ok,
      () => false
    )
  )
    break;
  else await pause(150);

const script = [...steps];
const browser = await chromium.launch();
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...args]);

/** One clip. The frames come from the browser itself, so the text is sharp on every screen. */
async function clip(name, size, width) {
  steps.splice(0, steps.length, ...script);
  rmSync(join(work, 'shopping-list.md'), { force: true });
  const context = await browser.newContext({ viewport: size, deviceScaleFactor: 2 });
  const page = await context.newPage();
  // A recording has no mouse pointer: draw one, so you can follow the clicks.
  await page.addInitScript(() => {
    addEventListener('DOMContentLoaded', () => {
      const dot = document.createElement('div');
      dot.innerHTML =
        '<svg width="26" height="26" viewBox="0 0 24 24"><path d="M4 2l15 12-7 1 4 7-3 1.600-4-7-5 5z" fill="#1f1e1d" stroke="#fff" stroke-width="1.500"/></svg>';
      dot.style.cssText = 'position:fixed;left:50%;top:50%;z-index:9999;pointer-events:none';
      document.body.append(dot);
      const move = (e) => {
        dot.style.left = `${e.clientX - 4}px`;
        dot.style.top = `${e.clientY - 2}px`;
      };
      addEventListener('mousemove', move, true);
    });
  });
  await page.goto(`${url}/#token=${KEY}`);
  if (size.width < 900) await page.locator('.open-menu').click();
  await page.getByRole('button', { name: '+ New chat' }).click();
  const box = page.getByRole('combobox', { name: /Ask anything/ });
  await box.waitFor();
  await page.waitForTimeout(900);

  const dir = join(temp, name);
  mkdirSync(dir);
  const frames = [];
  const cdp = await context.newCDPSession(page);
  cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    const file = join(dir, `${String(frames.length).padStart(5, '0')}.jpg`);
    writeFileSync(file, Buffer.from(data, 'base64'));
    frames.push({ file, at: metadata.timestamp });
    void cdp.send('Page.screencastFrameAck', { sessionId });
  });
  await cdp.send('Page.startScreencast', {
    format: 'jpeg',
    quality: 95,
    maxWidth: size.width * 2,
    maxHeight: size.height * 2,
  });
  const marks = {};
  const start = Date.now();
  const mark = (what) => (marks[what] = Math.round((Date.now() - start) / 100) / 10);
  const click = async (target) => {
    await target.scrollIntoViewIfNeeded();
    const at = await target.boundingBox();
    await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2, { steps: 28 });
    await page.waitForTimeout(350);
    await target.click();
  };
  mark('ask');
  await click(box);
  await box.pressSequentially('Make one shopping list from my three recipes', { delay: 42 });
  await page.waitForTimeout(400);
  await click(page.getByRole('button', { name: 'Send' }));
  await page.waitForTimeout(300);
  mark('read');
  const question = page.getByRole('group', { name: 'Change shopping-list.md?' });
  await question.waitFor();
  mark('wait');
  await page.getByText('Read 3 files', { exact: true }).waitFor();
  await question.scrollIntoViewIfNeeded();
  await page.waitForTimeout(3600);
  const hidden = await question.locator('pre').evaluate((pre) => pre.scrollHeight - pre.clientHeight);
  if (hidden > 2) throw new Error(`${name}: ${hidden}px of the change are hidden. Make the window taller.`);
  await page.screenshot({ path: join(temp, `${name}.png`) });
  await click(question.getByRole('button', { name: 'Allow', exact: true }));
  mark('done');
  await page.getByText('The list is in').first().waitFor();
  await page.waitForTimeout(3200);
  mark('undo');
  await click(page.getByRole('button', { name: 'Undo: shopping-list.md' }));
  await page.getByText('Put back: shopping-list.md').waitFor();
  await page.waitForTimeout(2200);
  const length = (Date.now() - start) / 1000;
  await cdp.send('Page.stopScreencast');
  await context.close();

  // Each frame stays until the next one came.
  const first = frames[0].at;
  const list = frames.map((f, i) => {
    const next = frames[i + 1]?.at ?? first + length;
    return `file '${f.file}'\nduration ${Math.max(0.01, next - f.at).toFixed(3)}`;
  });
  const listFile = join(temp, `${name}.txt`);
  writeFileSync(listFile, `${list.join('\n')}\nfile '${frames.at(-1).file}'\n`);
  const video = ['-vf', `fps=30,scale=${width}:-2:flags=lanczos`, '-c:v', 'libx264', '-crf', '24', '-preset', 'slow'];
  ffmpeg(
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    listFile,
    ...video,
    '-pix_fmt',
    'yuv420p',
    '-t',
    String(length),
    '-movflags',
    '+faststart',
    join(media, `${name}.mp4`)
  );
  execFileSync('cwebp', [
    '-quiet',
    '-q',
    '86',
    '-resize',
    String(width),
    '0',
    join(temp, `${name}.png`),
    '-o',
    join(media, `${name}.webp`),
  ]);
  return { length, marks };
}

/** The four pictures of the README and the guides. `ask` stops at the question before the write. */
async function picture(name, { size, theme = 'light', locale = 'en', ask = false }) {
  steps.splice(0, steps.length, ...script);
  rmSync(join(work, 'shopping-list.md'), { force: true });
  const context = await browser.newContext({ viewport: size });
  await context.addInitScript(
    ([t, l]) => {
      localStorage.setItem('uas-theme', t);
      localStorage.setItem('uas-locale', l);
    },
    [theme, locale]
  );
  const page = await context.newPage();
  await page.goto(`${url}/#token=${KEY}`);
  if (size.width < 900) await page.locator('.open-menu').click();
  if (ask) {
    await page.getByRole('button', { name: '+ New chat' }).click();
    await page.waitForTimeout(900); // the new chat opens
    await page.getByRole('combobox', { name: /Ask anything/ }).fill('Make one shopping list from my three recipes');
    await page.getByRole('button', { name: 'Send' }).click();
    await page.getByRole('group', { name: 'Change shopping-list.md?' }).waitFor();
  } else await page.getByRole('combobox').first().waitFor();
  await page.waitForTimeout(1200);
  await page.screenshot({ path: join(shots, `${name}.png`) });
  if (ask) {
    await page.getByRole('button', { name: 'Allow', exact: true }).click();
    await page.getByText('The list is in').first().waitFor();
  }
  await context.close();
}

try {
  await picture('desktop', { size: { width: 1360, height: 860 } });
  await picture('arabic', { size: { width: 1360, height: 860 }, locale: 'ar' });
  await picture('dark', { size: { width: 1360, height: 960 }, theme: 'dark', ask: true });
  await picture('phone', { size: { width: 390, height: 844 }, ask: true });
  const wide = await clip('job', { width: 1180, height: 880 }, 1770);
  const phone = await clip('job-phone', { width: 390, height: 844 }, 780);
  writeFileSync(join(media, 'job.json'), `${JSON.stringify({ wide, phone }, null, 2)}\n`);

  // ---- the safety card of a real plugin (this one goes online: it reads the project on GitHub)
  for (const [name, width] of [
    ['card', 1180],
    ['card-phone', 390],
  ]) {
    const still = await browser.newContext({ viewport: { width, height: 1100 }, deviceScaleFactor: 2 });
    const shop = await still.newPage();
    await shop.goto(`${url}/#token=${KEY}`);
    if (width < 900) await shop.locator('.open-menu').click();
    await shop.getByRole('navigation').getByRole('button', { name: 'Store' }).click();
    await shop.getByRole('button', { name: 'Add: Superpowers' }).click();
    const card = shop.locator('.store-card');
    await card.waitFor({ timeout: 90_000 });
    await shop.waitForTimeout(500);
    const png = join(temp, `${name}.png`);
    await card.screenshot({ path: png });
    execFileSync('cwebp', ['-quiet', '-q', '90', png, '-o', join(media, `${name}.webp`)]);
    await still.close();
  }
  process.stdout.write(readFileSync(join(media, 'job.json'), 'utf8'));
} finally {
  await browser.close();
  uas.kill();
  model.close();
  model.closeAllConnections();
  rmSync(temp, { recursive: true, force: true });
}
