/**
 * UAS — Chat API: the terminal chat, the app and the notch use it.
 *
 *   GET    /api/v1/chats?q=&limit=&cwd=
 *   POST   /api/v1/chats                 { cwd?, model?, mode? }
 *   GET    /api/v1/chats/commands?cwd=   everything a `/` can start
 *   GET    /api/v1/chats/workflows       the workflows that run in a chat; POST keeps one
 *   DELETE /api/v1/chats/workflows/:command
 *   GET    /api/v1/chats/files?cwd=&q=   file names for the `@` menu
 *   GET    /api/v1/chats/:id
 *   PATCH  /api/v1/chats/:id             { title?, model?, effort?, mode?, pinned?, worktree? }
 *   DELETE /api/v1/chats/:id
 *   GET    /api/v1/chats/:id/stream      SSE: the chat as it is now, then every change
 *   POST   /api/v1/chats/:id/messages    { text, files?, images?, confirm? } → { turnId }
 *   POST   /api/v1/chats/:id/files       { name, data } (base64) → { path }
 *   POST   /api/v1/chats/:id/approvals   { id, decision: approve | always | deny }
 *   POST   /api/v1/chats/:id/stop | branch { turnId? } | compact | undo { turnId, confirm? }
 *   POST   /api/v1/chats/:id/pictures        { text, prompt, shape?, big?, seed?, from?, confirm?, own?, local?, sound? } → { turnId }
 *   GET    /api/v1/chats/:id/pictures/:pic   the picture or sound
 *   POST   /api/v1/chats/:id/pictures/:pic   save it to Downloads → { path }
 *
 * Chats read and change files anywhere the owner points them, so on a company
 * server only its owner can use them.
 */
import { readdirSync, type Dirent } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { join, relative } from 'node:path';
import type { ChatEngine } from '../../control/chat/engine.js';
import { z } from 'zod';
import { ChatWorkflowSchema } from '../../control/chat/workflows.js';
import { ChatError } from '../../control/chat/error.js';
import type { Schedules } from '../../control/chat/schedules.js';
import { mediaOf } from '../../control/chat/picture-models.js';
import { SoundSchema } from '../../control/chat/share.js';
import { MAX_AGENTS, PRESETS } from '../../control/chat/team.js';
import { PICTURE_SHAPES, type ChatEvent } from '../../control/chat/contract.js';
import type { Reply } from './admin.js';
import { slashes } from '../../security/programs.js';

const STATUS: Record<ChatError['code'], number> = {
  missing: 404,
  busy: 409,
  big: 409,
  changed: 409,
  conflict: 409,
  file: 400,
  model: 400,
  mode: 400,
  input: 400,
};
const AgentPlanSchema = z.object({
  task: z.string().max(100_000),
  preset: z.enum(PRESETS).optional(),
  count: z.number().int().min(1).max(MAX_AGENTS).optional(),
  mode: z.string().max(20).optional(),
  model: z.string().max(500).optional(),
  agents: z
    .array(
      z.object({
        role: z.string().max(200),
        model: z.string().max(500).exactOptional(),
        mode: z.string().max(20).exactOptional(),
      })
    )
    .max(MAX_AGENTS)
    .optional(),
});
const PictureSchema = z.object({
  text: z.string().trim().min(1).max(4000),
  prompt: z.string().max(4000),
  shape: z.enum(PICTURE_SHAPES).optional(),
  big: z.boolean().optional(),
  seed: z.number().int().nonnegative().optional(),
  from: z.string().max(100).optional(),
  confirm: z.boolean().optional(),
  own: z.boolean().optional(),
  local: z.boolean().optional(),
  sound: SoundSchema.optional(),
});
const UPLOAD_MAX = 20_000_000;
const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'target', '__pycache__', '.venv']);

/** File and folder names that fit what was typed after `@`: the best and shortest first. */
export function findFiles(cwd: string, query: string, limit = 30, mostFolders = 5_000): string[] {
  const q = query.toLowerCase();
  const found: string[] = [];
  // Level by level, and the limit counts folders: a huge one does not hide what is near the top.
  const folders = [{ dir: cwd, depth: 0 }];
  for (const { dir, depth } of folders) {
    let entries: Dirent[] = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      // A folder we may not read: the others still count.
    }
    for (const e of entries) {
      if (SKIP.has(e.name) || (e.name.startsWith('.') && !q.startsWith('.'))) continue;
      const path = slashes(relative(cwd, join(dir, e.name))) + (e.isDirectory() ? '/' : '');
      if (path.toLowerCase().includes(q)) found.push(path);
      if (e.isDirectory() && depth < 12 && folders.length < mostFolders)
        folders.push({ dir: join(dir, e.name), depth: depth + 1 });
    }
  }
  const rank = (p: string): number => (p.toLowerCase().split('/').filter(Boolean).at(-1)!.startsWith(q) ? 0 : 1);
  return found.sort((a, b) => rank(a) - rank(b) || a.length - b.length || a.localeCompare(b)).slice(0, limit);
}

function stream(res: ServerResponse, engine: ChatEngine, id: string): void {
  engine.view(id); // an unknown chat is a normal 404, not an empty stream
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
  const end = engine.listen(id, (event: ChatEvent) => void res.write(`data: ${JSON.stringify(event)}\n\n`));
  const alive = setInterval(() => void res.write(': \n\n'), 20_000).unref();
  res.once('close', () => {
    clearInterval(alive);
    end();
  });
}

/** `undefined`: not found. `'sent'`: the stream took over the response. */
export async function chatRoute(
  method: string,
  path: string,
  url: URL,
  engine: ChatEngine,
  /** The folder of a chat that names none. */
  home: string,
  res: ServerResponse,
  body: (max?: number) => Promise<Record<string, unknown>>
): Promise<Reply | 'sent' | undefined> {
  const ok = (value: unknown): Reply => ({ status: 200, body: value });
  const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
  const pick = <K extends string>(b: Record<string, unknown>, keys: readonly K[]): Partial<Record<K, string>> =>
    Object.fromEntries(keys.flatMap((k) => (typeof b[k] === 'string' ? [[k, b[k]]] : []))) as Partial<
      Record<K, string>
    >;
  const flags = <K extends string>(b: Record<string, unknown>, keys: readonly K[]): Partial<Record<K, boolean>> =>
    Object.fromEntries(keys.flatMap((k) => (typeof b[k] === 'boolean' ? [[k, b[k]]] : []))) as Partial<
      Record<K, boolean>
    >;
  try {
    if (path === '/api/v1/chats' && method === 'GET') {
      const cwd = url.searchParams.get('cwd');
      const limit = Number(url.searchParams.get('limit') ?? 50);
      return ok({
        chats: engine.list({
          q: url.searchParams.get('q') ?? '',
          limit: Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 50,
          ...(cwd !== null ? { cwd } : {}),
        }),
      });
    }
    if (path === '/api/v1/chats' && method === 'POST') {
      const b = await body();
      const cwd = text(b['cwd']) ?? home;
      return ok({ chat: engine.create({ cwd, ...pick(b, ['model', 'mode']), ...flags(b, ['worktree']) }) });
    }
    if (path === '/api/v1/chats/commands' && method === 'GET')
      return ok({ commands: await engine.commands(url.searchParams.get('cwd') ?? home) });
    if (path === '/api/v1/chats/workflows') {
      if (method === 'GET') return ok({ workflows: engine.workflows.list() });
      if (method !== 'POST') return undefined;
      const spec = ChatWorkflowSchema.safeParse(await body());
      if (!spec.success) throw new ChatError('input', 'msg.invalid', {}, z.prettifyError(spec.error));
      return ok({ workflow: engine.workflows.add(spec.data) });
    }
    const kept = /^\/api\/v1\/chats\/workflows\/([a-z0-9-]+)$/.exec(path);
    if (kept !== null)
      return method === 'DELETE' && engine.workflows.remove(kept[1]!) ? ok({ removed: true }) : undefined;
    if (path === '/api/v1/chats/files' && method === 'GET')
      return ok({ files: findFiles(url.searchParams.get('cwd') ?? home, url.searchParams.get('q') ?? '') });

    const picture = /^\/api\/v1\/chats\/([^/]+)\/pictures(?:\/([^/]+))?$/.exec(path);
    if (picture !== null) {
      const [id, name] = [decodeURIComponent(picture[1]!), picture[2]];
      if (name === undefined) {
        if (method !== 'POST') return undefined;
        const input = PictureSchema.safeParse(await body());
        if (!input.success) throw new ChatError('input', 'msg.invalid', {}, z.prettifyError(input.error));
        return ok(engine.makePicture(id, input.data));
      }
      if (method === 'POST') return ok({ path: engine.savePicture(id, name) });
      if (method !== 'GET') return undefined;
      const data = engine.picture(id, name);
      res.writeHead(200, {
        'content-type': mediaOf(data).type,
        'content-length': data.length,
        'cache-control': 'private, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
      });
      res.end(data);
      return 'sent';
    }
    const match =
      /^\/api\/v1\/chats\/([^/]+)(?:\/(stream|messages|files|approvals|stop|branch|compact|undo|agents|changes|merge))?$/.exec(
        path
      );
    if (match === null) return undefined;
    const id = decodeURIComponent(match[1]!);
    const action = match[2];
    if (method === 'GET') {
      if (action === undefined) return ok({ chat: engine.view(id) });
      if (action === 'changes') return ok({ changes: await engine.agentChanges(id) });
      if (action !== 'stream') return undefined;
      stream(res, engine, id);
      return 'sent';
    }
    if (method === 'DELETE' && action === undefined) {
      engine.remove(id);
      return ok({ removed: true });
    }
    if (method === 'PATCH' && action === undefined) {
      const b = await body();
      return ok({
        chat: engine.patch(id, {
          ...pick(b, ['title', 'model', 'effort', 'mode']),
          ...flags(b, ['pinned', 'worktree']),
        }),
      });
    }
    if (method !== 'POST' || action === undefined || action === 'stream') return undefined;
    if (action === 'files') {
      const b = await body(UPLOAD_MAX * 1.4);
      const data = Buffer.from(text(b['data']) ?? '', 'base64');
      if (data.length === 0) throw new ChatError('file', 'msg.emptyFile');
      if (data.length > UPLOAD_MAX)
        throw new ChatError('file', 'msg.fileBig', { name: text(b['name']) ?? '', limit: '20 MB' });
      return ok({ path: engine.upload(id, text(b['name']) ?? 'file', data) });
    }
    const b = await body();
    switch (action) {
      case 'messages': {
        const files = Array.isArray(b['files']) ? b['files'].filter((f): f is string => typeof f === 'string') : [];
        return ok(await engine.send(id, { text: text(b['text']) ?? '', files, ...flags(b, ['confirm']) }));
      }
      case 'approvals': {
        const decision = b['decision'];
        if (decision !== 'approve' && decision !== 'always' && decision !== 'deny')
          throw new ChatError('input', 'msg.invalid', {}, 'decision: approve, always, deny');
        engine.decide(id, text(b['id']) ?? '', decision);
        return ok({ ok: true });
      }
      case 'stop':
        return ok({ stopping: engine.stop(id) });
      case 'branch':
        return ok({ chat: engine.branch(id, text(b['turnId'])) });
      case 'agents': {
        const plan = AgentPlanSchema.safeParse(b);
        if (!plan.success) throw new ChatError('input', 'msg.agentCount', {}, z.prettifyError(plan.error));
        await engine.runAgents(id, plan.data);
        return ok({ ok: true });
      }
      case 'merge':
        return ok(await engine.mergeAgent(id));
      case 'compact':
        await engine.compact(id);
        return ok({ ok: true });
      default:
        return ok(engine.undoTurn(id, text(b['turnId']) ?? '', b['confirm'] === true));
    }
  } catch (err) {
    if (!(err instanceof ChatError)) throw err;
    return { status: STATUS[err.code], body: { ...err.body(), code: err.code } };
  }
}

/** Scheduled tasks. `undefined`: not found. */
export async function scheduleRoute(
  method: string,
  path: string,
  schedules: Schedules,
  body: () => Promise<Record<string, unknown>>
): Promise<Reply | undefined> {
  const ok = (value: unknown): Reply => ({ status: 200, body: value });
  try {
    if (path === '/api/v1/schedules') {
      if (method === 'GET') return ok({ schedules: schedules.list() });
      return method === 'POST' ? ok({ schedule: schedules.add(await body()) }) : undefined;
    }
    const match = /^\/api\/v1\/schedules\/([^/]+)(\/run)?$/.exec(path);
    if (match === null) return undefined;
    const id = decodeURIComponent(match[1]!);
    if (match[2] !== undefined) return method === 'POST' ? ok({ schedule: await schedules.run(id) }) : undefined;
    if (method === 'PATCH') return ok({ schedule: schedules.patch(id, await body()) });
    if (method !== 'DELETE') return undefined;
    schedules.remove(id);
    return ok({ removed: true });
  } catch (err) {
    if (!(err instanceof ChatError)) throw err;
    return { status: STATUS[err.code], body: { ...err.body(), code: err.code } };
  }
}
