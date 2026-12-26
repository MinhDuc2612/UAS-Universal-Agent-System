/**
 * UAS — Find what a folder offers, whatever tool it was made for, and copy the
 * chosen parts into the one layout that UAS loads (ECC: agents/, skills/, …).
 *
 * Read: UAS/ECC folders, SKILL.md folders (Claude, Codex, Superpowers,
 * opencode), Claude plugins and marketplaces, opencode config, MCP config
 * files, and UAS plugins. This only reads text. Nothing from the folder runs.
 */
import { mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { PLUGIN_MANIFEST, PluginManifestSchema } from '../../interop/plugins/index.js';
import { parseFrontmatter } from '../frontmatter.js';
import type { McpTemplate } from './catalog.js';
import { copyTree } from './copy.js';

export const PART_KINDS = [
  'skill',
  'agent',
  'command',
  'rule',
  'context',
  'workflow',
  'hook',
  'mcp',
  'plugin',
] as const;
export type PartKind = (typeof PART_KINDS)[number];

export interface Part {
  /** `<kind>:<name>`: what `--only` and the card use. */
  readonly id: string;
  readonly kind: PartKind;
  readonly name: string;
  readonly description: string;
  /** Path in the source folder. */
  readonly path: string;
  /** `mcp` only. `<...>` in a value is what the user must give. */
  readonly server?: McpTemplate;
  /** Why this part cannot be added. */
  readonly blocked?: string;
}

export interface MarketPlugin {
  readonly name: string;
  readonly description: string;
  /** The plugin names its own skills, agents and commands: only these are part of it. */
  readonly listed?: readonly string[];
  /** A folder in this source, or another repo. */
  readonly at: { readonly path: string } | { readonly repo: string; readonly ref?: string; readonly path?: string };
}

/** Folders that belong to a skill, next to its SKILL.md. */
const SKILL_DIRS = new Set(['scripts', 'references', 'reference', 'assets', 'resources', 'templates', 'examples']);

export interface Found {
  readonly name?: string;
  readonly description?: string;
  readonly parts: readonly Part[];
  /** A marketplace with several plugins and nothing chosen yet. */
  readonly plugins?: readonly MarketPlugin[];
}

/** What a server's files are called when it runs from the added folder. */
export const PLUGIN_ROOT = '${CLAUDE_PLUGIN_ROOT}';
/** Where the whole source is kept when a hook or a server needs its other files. */
export const TREE = 'plugin';

const MAX_FILES = 20_000;
const MAX_TEXT = 1_000_000;
const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'target', '.venv', 'vendor', '__pycache__']);
/** Hidden folders where tools keep skills. Other hidden folders are not for sharing. */
const TOOL_DIRS = new Set(['.claude', '.codex', '.opencode', '.agents']);

/** Letters without their accents: "viết thư" becomes `viet-thu`, not `vi-t-th`. */
export const plain = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/gi, 'd');
const slug = (s: string): string =>
  plain(s)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, 64);
const oneLine = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 300) : '');
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const posix = (p: string): string => p.split(sep).join('/');

function readText(path: string): string | undefined {
  try {
    return statSync(path).size <= MAX_TEXT ? readFileSync(path, 'utf8') : undefined;
  } catch {
    return undefined;
  }
}
function readJson(path: string): Record<string, unknown> | undefined {
  try {
    // opencode.json may have comments on their own lines and trailing commas.
    const text = (readText(path) ?? '').replace(/^\s*\/\/.*$/gm, '').replace(/,(\s*[}\]])/g, '$1');
    const data = JSON.parse(text) as unknown;
    return isRecord(data) ? data : undefined;
  } catch {
    return undefined;
  }
}

/** Every file, visible folders first, so a copy in `.claude/` never hides the original. */
function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => {
      const hidden = Number(a.name.startsWith('.')) - Number(b.name.startsWith('.'));
      return hidden !== 0 ? hidden : a.name.localeCompare(b.name);
    });
    for (const e of entries) {
      if (out.length >= MAX_FILES) return;
      const full = join(dir, e.name);
      const isDir =
        e.isDirectory() || (e.isSymbolicLink() && statSync(full, { throwIfNoEntry: false })?.isDirectory() === true);
      if (isDir) {
        // Do not follow folder links: the real folder is in the list already.
        if (e.isSymbolicLink() || SKIP.has(e.name) || (e.name.startsWith('.') && !TOOL_DIRS.has(e.name))) continue;
        walk(full);
      } else out.push(posix(relative(root, full)));
    }
  };
  walk(root);
  return out;
}

const AGENT = /^(?:(?:\.claude|\.codex)\/)?agents\/.+\.md$|^(?:\.opencode\/)?agents?\/[^/]+\.md$/;
const COMMAND = /^(?:\.claude\/)?commands\/.+\.md$|^\.opencode\/commands?\/.+\.md$/;
const NOT_CONTENT = /^(?:readme|license|changelog|contributing|index|agents|claude)(?:\.[a-z-]+)?\.md$/i;
const PLACEHOLDER = /YOUR_[A-Z0-9_]*|<[^<>]+>/;
const SECRET_WORD = /key|token|secret|password|credential|auth/i;

/** `${NAME}` and `YOUR_KEY_HERE` become `<NAME>`: something the user fills in. */
const toTemplate = (value: string, name: string): string =>
  value
    .replace(
      /\$\{(?!CLAUDE_PLUGIN_ROOT)(?:env:)?([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}|\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g,
      (_m, a, b) => `<${a ?? b}>`
    )
    .replace(/YOUR_[A-Z0-9_]*/g, `<${name}>`);
const templates = (raw: unknown): Record<string, string> =>
  Object.fromEntries(
    Object.entries(isRecord(raw) ? raw : {}).map(([k, v]) => [
      k,
      typeof v === 'string' && v === '' ? `<${k}>` : toTemplate(String(v), k),
    ])
  );

/** One server entry of Claude, opencode, Cursor or VS Code. */
export function readServer(raw: unknown): { server?: McpTemplate; blocked?: string } {
  if (!isRecord(raw)) return { blocked: 'its settings are not readable' };
  if (String(raw['type']).toLowerCase() === 'sse') return { blocked: 'it uses the old SSE way, which UAS cannot run' };
  const url = raw['url'] ?? raw['serverUrl'];
  if (typeof url === 'string') {
    if (!/^https:\/\//.test(url)) return { blocked: 'its address is not https' };
    if (PLACEHOLDER.test(toTemplate(url, 'url')) || !URL.canParse(url))
      return { blocked: 'its address has a value to fill in' };
    const headers = templates(raw['headers']);
    return { server: { url, ...(Object.keys(headers).length > 0 ? { headers } : {}) } };
  }
  const line = Array.isArray(raw['command']) ? raw['command'].map(String) : [String(raw['command'] ?? '')];
  const command = line[0] ?? '';
  const more = Array.isArray(raw['args']) ? raw['args'].map(String) : [];
  const args = [...line.slice(1), ...more].map((a) => toTemplate(a, 'value'));
  if (command === '') return { blocked: 'it has no command' };
  // Every program on this computer can read a command line, and the config file keeps it.
  if (args.some((a, i) => PLACEHOLDER.test(a) && SECRET_WORD.test(`${args[i - 1] ?? ''} ${a}`)))
    return { blocked: 'it needs a key in its command line' };
  const env = templates(raw['env'] ?? raw['environment']);
  return { server: { command, args, ...(Object.keys(env).length > 0 ? { env } : {}) } };
}

/** The servers of a config file: `mcpServers`, VS Code's `servers`, opencode's `mcp`, or the bare list of a plugin. */
function serversIn(data: Record<string, unknown> | undefined): Record<string, unknown> {
  if (data === undefined) return {};
  for (const key of ['mcpServers', 'servers', 'mcp']) if (isRecord(data[key])) return data[key];
  return Object.values(data).length > 0 &&
    Object.values(data).every((v) => isRecord(v) && ('command' in v || 'url' in v))
    ? data
    : {};
}

/** Read the plugins of a Claude marketplace. Sources that are not on GitHub are left out. */
function marketplace(root: string): MarketPlugin[] | undefined {
  const data = readJson(join(root, '.claude-plugin', 'marketplace.json'));
  if (data === undefined || !Array.isArray(data['plugins'])) return undefined;
  return data['plugins'].filter(isRecord).flatMap((p): MarketPlugin[] => {
    const name = typeof p['name'] === 'string' ? p['name'] : '';
    const listed = ['skills', 'agents', 'commands'].flatMap((k) => {
      const v = p[k];
      return (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === 'string');
    });
    const about = {
      name,
      description: oneLine(p['description']),
      ...(listed.length > 0 ? { listed: listed.map((x) => x.replace(/^\.\//, '').replace(/\/+$/, '')) } : {}),
    };
    const src = p['source'];
    if (!/^[A-Za-z0-9][\w.-]{0,63}$/.test(name)) return [];
    if (typeof src === 'string') {
      const path = posix(relative(root, resolve(root, src)));
      return path.startsWith('..') ? [] : [{ ...about, at: { path } }];
    }
    if (!isRecord(src)) return [];
    const link = String(src['repo'] ?? src['url'] ?? '');
    const repo = /^(?:https:\/\/github\.com\/)?([^/\s]+\/[^/\s]+?)(?:\.git)?$/.exec(link)?.[1];
    if (repo === undefined) return [];
    const ref = src['sha'] ?? src['ref'];
    const path = src['path'];
    return [
      {
        ...about,
        at: {
          repo,
          ...(typeof ref === 'string' ? { ref } : {}),
          ...(typeof path === 'string' ? { path: path.replace(/^\.\//, '') } : {}),
        },
      },
    ];
  });
}

/** Find every part in `root`. With `plugin`, only that plugin of a marketplace. */
export function detect(root: string, plugin?: string): Found {
  const market = marketplace(root);
  if (market !== undefined) {
    const chosen = plugin !== undefined ? market.filter((p) => p.name === plugin) : market;
    // One plugin that is the whole repo is the usual case: no question to ask.
    const only = chosen.length === 1 ? chosen[0] : undefined;
    // Some projects list only a small installer and keep their real skills at the top: then show the project.
    const whole = (): boolean =>
      only !== undefined &&
      plugin === undefined &&
      'path' in only.at &&
      read(root).parts.length > read(join(root, only.at.path)).parts.length;
    if (only === undefined || !('path' in only.at)) return { parts: [], plugins: chosen };
    if (only.at.path !== '' && !whole()) return { parts: [], plugins: chosen };
    if (only.at.path === '' && only.listed !== undefined) return onlyListed(read(root), only);
  }
  return read(root);
}

/** The parts of a folder that a marketplace entry names. Servers and hooks are not named there, so they stay out. */
export function onlyListed(found: Found, plugin: MarketPlugin): Found {
  const listed = plugin.listed;
  if (listed === undefined) return found;
  const inside = (path: string): boolean => listed.some((l) => l === '' || path === l || path.startsWith(`${l}/`));
  return {
    name: plugin.name,
    description: plugin.description,
    parts: found.parts.filter((p) => p.server === undefined && p.kind !== 'hook' && inside(p.path)),
  };
}

/** Find every part of one folder. */
function read(root: string): Found {
  const manifest = readJson(join(root, '.claude-plugin', 'plugin.json'));
  const about = {
    ...(typeof manifest?.['name'] === 'string' ? { name: manifest['name'] } : {}),
    ...(oneLine(manifest?.['description']) !== '' ? { description: oneLine(manifest?.['description']) } : {}),
  };
  const uas = readJson(join(root, PLUGIN_MANIFEST));
  if (uas !== undefined) {
    const parsed = PluginManifestSchema.safeParse(uas);
    const name = parsed.success ? parsed.data.id : basename(root);
    const part: Part = {
      id: `plugin:${name}`,
      kind: 'plugin',
      name,
      description: parsed.success ? oneLine(parsed.data.description) || parsed.data.name : '',
      path: '',
      ...(parsed.success ? {} : { blocked: 'its uas-plugin.json is not valid' }),
    };
    return { name, ...(part.description !== '' ? { description: part.description } : {}), parts: [part] };
  }

  const parts = new Map<string, Part>();
  const add = (kind: PartKind, name: string, path: string, description: string, more: Partial<Part> = {}): void => {
    const id = `${kind}:${name}`;
    if (name !== '' && !parts.has(id)) parts.set(id, { id, kind, name, description, path, ...more });
  };
  const files = listFiles(root);
  for (const file of files) {
    const name = basename(file);
    if (name === 'SKILL.md') {
      const { data } = parseFrontmatter(readText(join(root, file)) ?? '');
      const folder = dirname(file) === '.' ? '' : dirname(file);
      if (typeof data['name'] === 'string' && oneLine(data['description']) !== '')
        add('skill', slug(data['name']) || slug(basename(folder)), folder, oneLine(data['description']));
    } else if (AGENT.test(file) && !NOT_CONTENT.test(name)) {
      const { data } = parseFrontmatter(readText(join(root, file)) ?? '');
      // Without a header it is a document about agents, not an agent.
      if (Object.keys(data).length > 0) add('agent', slug(name.slice(0, -3)), file, oneLine(data['description']));
    } else if (COMMAND.test(file) && !NOT_CONTENT.test(name)) {
      const { data } = parseFrontmatter(readText(join(root, file)) ?? '');
      add('command', slug(name.slice(0, -3)), file, oneLine(data['description']));
    } else if (/^contexts\/[^/]+\.md$/.test(file) && !NOT_CONTENT.test(name))
      add('context', slug(name.slice(0, -3)), file, '');
    else if (/^workflows\/[^/]+\.workflow\.js$/.test(file))
      add('workflow', slug(name.replace('.workflow.js', '')), file, '');
    else if (/^rules\/[^/]+/.test(file) && name.endsWith('.md')) {
      const pack = file.split('/')[1]!;
      if (!NOT_CONTENT.test(pack)) add('rule', slug(pack.replace(/\.md$/, '')), `rules/${pack}`, '');
    }
  }
  const hooks = readJson(join(root, 'hooks', 'hooks.json'));
  if (isRecord(hooks?.['hooks']) && Object.keys(hooks['hooks']).length > 0)
    add('hook', 'hooks', 'hooks/hooks.json', Object.keys(hooks['hooks']).join(', '));

  const listed = manifest?.['mcpServers'];
  const configs: [string, Record<string, unknown>][] = [
    ...(isRecord(listed) ? [['.claude-plugin/plugin.json', listed] as [string, Record<string, unknown>]] : []),
    ...[
      '.mcp.json',
      'mcp.json',
      'claude_desktop_config.json',
      '.cursor/mcp.json',
      '.vscode/mcp.json',
      'opencode.json',
      'opencode.jsonc',
      '.opencode/opencode.json',
    ].map((f): [string, Record<string, unknown>] => [f, serversIn(readJson(join(root, f)))]),
  ];
  for (const [file, servers] of configs)
    for (const [name, raw] of Object.entries(servers)) {
      const read = readServer(raw);
      add(
        'mcp',
        slug(name).replace(/\./g, '-').slice(0, 48),
        file,
        isRecord(raw) ? oneLine(raw['description']) : '',
        read
      );
    }
  return { ...about, parts: [...parts.values()] };
}

/** True when a chosen part uses other files of its source, so the whole source must be kept. */
export const needsTree = (parts: readonly Part[]): boolean =>
  parts.some((p) => p.kind === 'hook' || (p.server !== undefined && JSON.stringify(p.server).includes(PLUGIN_ROOT)));

/** Where `layout` puts a content part: the path that the capability gets. */
export function layoutPath(p: Part): string {
  if (p.kind === 'skill') return `skills/${p.name}/SKILL.md`;
  if (p.kind === 'agent') return `agents/${p.name}.md`;
  if (p.kind === 'command') return `commands/${p.name}.md`;
  if (p.kind === 'context') return `contexts/${p.name}.md`;
  return p.path;
}

/** Copy the chosen content parts of `root` into the layout that UAS loads. `out` must be new. */
export async function layout(
  root: string,
  parts: readonly Part[],
  out: string,
  tree = needsTree(parts)
): Promise<void> {
  const copy = async (from: string, to: string): Promise<void> => {
    mkdirSync(dirname(join(out, to)), { recursive: true });
    await copyTree(join(root, from), join(out, to), {
      dereference: true,
      skip: (path) =>
        relative(root, path)
          .split(sep)
          .some((s) => s === '.git' || s === 'node_modules'),
    });
  };
  mkdirSync(out, { recursive: true });
  const top = readdirSync(root);
  for (const name of top) if (/^(?:licen[cs]e|notice|copying)(?:\.|$)/i.test(name)) await copy(name, name);
  for (const p of parts) {
    if (p.kind === 'skill' && p.path === '' && parts.length > 1) {
      // A skill at the top of a project with more in it: take its own files, not the whole project.
      for (const name of top)
        if (name === 'SKILL.md' || SKILL_DIRS.has(name)) await copy(name, `skills/${p.name}/${name}`);
    } else if (p.kind === 'skill') await copy(p.path, `skills/${p.name}`);
    else if (p.kind !== 'mcp' && p.kind !== 'plugin') await copy(p.path, layoutPath(p));
  }
  if (tree) await copy('', TREE);
}

export const hasContent = (parts: readonly Part[]): boolean =>
  parts.some((p) => p.kind !== 'mcp' && p.kind !== 'plugin') || needsTree(parts);
