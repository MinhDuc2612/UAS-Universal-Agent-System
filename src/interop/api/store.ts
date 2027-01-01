/**
 * UAS — Store API: the app's Store page and `uas add` use it.
 *
 *   GET    /api/v1/store/catalog
 *   GET    /api/v1/store/installed
 *   GET    /api/v1/store/servers/<words>      the public MCP list: { servers }
 *   GET    /api/v1/store/logo/<input>         the logo of `mcp:<name>`, `github.com/<owner>/<repo>` or a Store id
 *   POST   /api/v1/store/add                   { input, dryRun: true }         → the safety card
 *                                              { token, only?, values?, on? }  → added
 *   PATCH  /api/v1/store/installed/:id         { on, part? }
 *   POST   /api/v1/store/installed/:id/update  → the card of the newest version, or { latest: true }
 *   DELETE /api/v1/store/installed/:id
 *   POST   /api/v1/store/pick-folder           a folder window on this computer (owner only)
 *
 * Writes need `admin`: they change what every run on this server uses. Values
 * for a server's keys arrive here once, go to the encrypted secrets, and are
 * never sent back.
 */
import { execFile } from 'node:child_process';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { Store, StoreError } from '../../ecosystem/store/index.js';
import { logoKind } from '../../ecosystem/store/logos.js';
import { parseSource } from '../../ecosystem/store/source.js';
import { resolveHomeDir, type UasRuntime } from '../../runtime/factory.js';
import { loadMasterKey, SecretStore } from '../../security/secrets.js';
import { KeychainTokenStore } from '../../security/token-store.js';
import type { Reply } from './admin.js';
import { powershell } from '../../security/token-store.js';

export function createStore(runtime: UasRuntime, configDir: string, reload: () => Promise<void>): Store {
  const home = resolveHomeDir(runtime.config);
  return new Store({
    home,
    configDir,
    capabilities: runtime.capabilities,
    trustedKeys: runtime.config.capabilities.trustedKeys,
    audit: runtime.audit,
    reload,
    secrets: async () =>
      new SecretStore({
        path: join(home, 'secrets.json'),
        key: await loadMasterKey({ homeDir: home, keychain: new KeychainTokenStore() }),
        actor: 'store',
        audit: runtime.audit,
      }),
  });
}

const list = (v: unknown): string[] | undefined =>
  Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : undefined;

export async function storeRoute(
  method: string,
  path: string,
  store: Store,
  cwd: string,
  owner: boolean,
  body: () => Promise<Record<string, unknown>>,
  res: ServerResponse
): Promise<Reply | 'sent' | undefined> {
  try {
    if (method === 'GET' && path === '/api/v1/store/catalog') return { status: 200, body: await store.catalog() };
    if (method === 'GET' && path === '/api/v1/store/installed')
      return { status: 200, body: { items: store.installed() } };
    if (method === 'GET' && path.startsWith('/api/v1/store/servers/')) {
      const words = decodeURIComponent(path.slice('/api/v1/store/servers/'.length));
      return { status: 200, body: { servers: await store.servers(words) } };
    }
    const asked = /^\/api\/v1\/store\/logo\/([^/]+)$/.exec(path)?.[1];
    if (method === 'GET' && asked !== undefined) {
      const logo = await store.logo(decodeURIComponent(asked));
      const type = logo === undefined ? undefined : logoKind(logo);
      if (logo === undefined || type === undefined) {
        // Not an error: the page shows the first letter.
        res.writeHead(204);
        res.end();
        return 'sent';
      }
      res.writeHead(200, {
        'content-type': type,
        'content-length': logo.length,
        'cache-control': 'private, max-age=86400',
        'x-content-type-options': 'nosniff',
        // The file is from the web. An SVG opened as a page must not run anything.
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      });
      res.end(logo);
      return 'sent';
    }
    if (method === 'POST' && path === '/api/v1/store/pick-folder') {
      if (!owner) return { status: 403, body: { error: 'Owner key required' } };
      return { status: 200, body: { path: (await pickFolder()) ?? null } };
    }
    if (method === 'POST' && path === '/api/v1/store/add') {
      const b = await body();
      if (typeof b['token'] === 'string') {
        const values = b['values'];
        const only = list(b['only']);
        const on = list(b['on']);
        const item = await store.add(b['token'], {
          ...(only !== undefined ? { only } : {}),
          ...(on !== undefined ? { on } : {}),
          ...(typeof values === 'object' && values !== null
            ? { values: Object.fromEntries(Object.entries(values).map(([k, v]) => [k, String(v)])) }
            : {}),
        });
        return { status: 200, body: { item } };
      }
      if (typeof b['input'] !== 'string' || b['dryRun'] !== true)
        return { status: 400, body: { error: 'Send input with dryRun, then the token.' } };
      // A folder on the server's disk is the owner's to read, not a company user's.
      if (!owner && parseSource(b['input'], cwd).type === 'folder')
        return { status: 403, body: { error: 'Only the server owner can add a folder.' } };
      return { status: 200, body: { plan: await store.plan(b['input'], cwd) } };
    }
    const match = /^\/api\/v1\/store\/installed\/([^/]+)(\/update)?$/.exec(path);
    if (match === null) return undefined;
    const id = decodeURIComponent(match[1]!);
    if (match[2] !== undefined) {
      if (method !== 'POST') return undefined;
      const plan = await store.update(id);
      return { status: 200, body: plan === undefined ? { latest: true } : { plan } };
    }
    if (method === 'DELETE') {
      await store.remove(id);
      return { status: 200, body: { removed: true } };
    }
    if (method === 'PATCH') {
      const b = await body();
      if (typeof b['on'] !== 'boolean') return { status: 400, body: { error: 'on must be true or false' } };
      const part = typeof b['part'] === 'string' ? b['part'] : undefined;
      return { status: 200, body: { item: await store.switch(id, b['on'], part) } };
    }
    return undefined;
  } catch (err) {
    if (!(err instanceof StoreError)) throw err;
    return {
      status: 400,
      body: err.body(),
    };
  }
}

/** The computer's own folder window. `undefined` when the user cancels or there is none. */
function pickFolder(): Promise<string | undefined> {
  const [file, args]: [string, string[]] =
    process.platform === 'darwin'
      ? [
          'osascript',
          ['-e', 'activate', '-e', 'POSIX path of (choose folder with prompt "Choose a folder to add to UAS")'],
        ]
      : process.platform === 'win32'
        ? [
            powershell(),
            [
              '-NoProfile',
              '-STA',
              '-Command',
              // UTF-8: else Vietnamese letters in the path get lost. The empty window on top brings the dialog to the front.
              '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $top = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }; $d = New-Object System.Windows.Forms.FolderBrowserDialog; if ($d.ShowDialog($top) -eq "OK") { $d.SelectedPath }',
            ],
          ]
        : ['zenity', ['--file-selection', '--directory']];
  return new Promise((done) => {
    execFile(file, args, { timeout: 120_000, windowsHide: true }, (err, stdout) => {
      const path = stdout
        .replace(/^\uFEFF/, '')
        .trim()
        .replace(/(.)\/$/, '$1');
      done(err !== null || path === '' ? undefined : path);
    });
  });
}
