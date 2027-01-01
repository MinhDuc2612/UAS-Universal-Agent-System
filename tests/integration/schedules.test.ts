import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ChatEngine } from '../../src/control/chat/engine.js';
import { dueAt, Schedules } from '../../src/control/chat/schedules.js';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import type { ChatResponse } from '../../src/intelligence/providers/interface.js';
import { ApprovalQueue } from '../../src/interop/api/approvals.js';
import { UasApiServer } from '../../src/interop/api/server.js';
import { createRuntime, type UasRuntime } from '../../src/runtime/factory.js';
import { createStorage, type StorageBackend } from '../../src/runtime/storage/index.js';
import { requiredPermission } from '../../src/security/identity.js';
import { HostShell } from '../../src/security/sandbox.js';

let dir: string;
let work: string;
let storage: StorageBackend;
let runtime: UasRuntime;
let approvals: ApprovalQueue;
let engine: ChatEngine;
let clock: number;
let schedules: Schedules;
/** Friday 2026-12-25 in local time. */
const at = (hour: number, minute = 0, day = 25): number => new Date(2026, 11, day, hour, minute).getTime();
const every = [0, 1, 2, 3, 4, 5, 6];
const model = {
  async chat(): Promise<ChatResponse> {
    const usage = { inputTokens: 1, outputTokens: 1 };
    return { model: 'm', content: [{ type: 'text', text: 'All tests pass.' }], stopReason: 'end', usage };
  },
};

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'uas-sched-')));
  work = join(dir, 'dự án của tôi');
  mkdirSync(work);
  approvals = new ApprovalQueue();
  storage = createStorage({ backend: 'memory' });
  runtime = createRuntime({
    cwd: work,
    config: UasConfigSchema.parse({ homeDir: join(dir, 'home'), storage: { backend: 'memory' }, defaultModel: 'm' }),
    provider: model,
    approver: approvals.approver,
    storage,
    sandboxBackend: new HostShell(),
  });
  engine = new ChatEngine({ base: runtime, runtimeFor: () => runtime, approvals, home: join(dir, 'home') });
  clock = at(7);
  schedules = new Schedules(
    storage,
    runtime.audit,
    () => engine,
    () => clock
  );
});
afterEach(() => {
  engine.close();
  runtime.close();
  rmSync(dir, { recursive: true, force: true });
});
const add = (more: Record<string, unknown> = {}) =>
  schedules.add({ text: 'Run the tests', cwd: work, time: '08:00', days: every, mode: 'auto', ...more });
const chats = (): number => engine.list().length;

it('knows when a time has come', () => {
  const s = { time: '08:00', days: every, since: at(7) };
  expect(dueAt(s, at(7, 59))).toBeUndefined();
  expect(dueAt(s, at(8))).toBe(at(8));
  expect(dueAt({ ...s, since: at(8) }, at(8, 1))).toBeUndefined(); // done
  expect(dueAt({ ...s, days: [6] }, at(8))).toBeUndefined(); // only on Saturday
  // The computer slept: late is fine, but not half a day.
  expect(dueAt({ ...s, since: at(8, 0, 24) }, at(19))).toBe(at(8));
  expect(dueAt({ ...s, since: at(8, 0, 23) }, at(7))).toBeUndefined();
  // Just before midnight, seen just after it: the day of the time counts, not the day of now.
  expect(dueAt({ time: '23:59', days: [5], since: at(9) }, at(0, 1, 26))).toBe(at(23, 59));
});

it('runs once at its time, in a new chat, and says how it went', async () => {
  add();
  await schedules.tick();
  expect(chats()).toBe(0);
  clock = at(8, 0);
  await schedules.tick();
  await schedules.tick();
  expect(chats()).toBe(1);
  const { chat } = schedules.list()[0]!.last!;
  await expect.poll(() => schedules.list()[0]!.state).toBe('done');
  expect(engine.view(chat!)).toMatchObject({ cwd: work, mode: 'auto', title: 'Run the tests' });
  clock = at(8, 0, 26);
  await schedules.tick();
  expect(chats()).toBe(2);
  // The chat was deleted: the task stays.
  engine.remove(schedules.list()[0]!.last!.chat!);
  expect(schedules.list()[0]!.last).toEqual({ at: clock });
});

it('stays quiet when it is off, and does not make up for the time it was off', async () => {
  const { id } = add({ on: false });
  clock = at(9);
  await schedules.tick();
  schedules.patch(id, { on: true });
  await schedules.tick();
  expect(chats()).toBe(0);
  schedules.patch(id, { time: '10:00' });
  clock = at(10);
  await schedules.tick();
  expect(chats()).toBe(1);
  schedules.remove(id);
  expect(schedules.list()).toEqual([]);
});

it('says why a run did not start, leaves no empty chat, and does not try again at once', async () => {
  const { id } = add();
  rmSync(work, { recursive: true });
  clock = at(8);
  await schedules.tick();
  await schedules.tick();
  expect(chats()).toBe(0);
  expect(schedules.list()[0]!.last).toMatchObject({ at: at(8), problem: { key: 'msg.noFolder' } });
  await expect(schedules.run('nobody')).rejects.toMatchObject({ code: 'missing' });
  schedules.remove(id);
});

it.each([
  [{ time: '8:00' }],
  [{ time: '24:00' }],
  [{ days: [] }],
  [{ days: [7] }],
  [{ text: '  ' }],
  [{ mode: 'full-auto' }],
  [{ cwd: 'relative' }],
  [{ cwd: '/no/such/folder' }],
])('refuses %j', (more) => {
  expect(() => add(more)).toThrow();
  expect(schedules.list()).toEqual([]);
});

it('takes a folder with quotes around it, as "Copy as path" of Windows gives it', () => {
  expect(add({ cwd: `"${dir}"` }).cwd).toBe(realpathSync.native(dir));
});

it('works through the API, for the owner only', async () => {
  const server = new UasApiServer({
    runtime,
    approvals: new ApprovalQueue(),
    configDir: join(dir, 'home'),
    apiKey: 'local-test',
  });
  const base = `${server.baseUrl(await server.listen())}/api/v1/schedules`;
  const call = async (method: string, path = '', body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers: { authorization: 'Bearer local-test', 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test reads loose JSON
    return { status: res.status, json: (await res.json()) as any };
  };
  try {
    expect((await fetch(base)).status).toBe(401);
    expect(requiredPermission('GET', '/api/v1/schedules')).toBe('admin');
    expect(requiredPermission('POST', '/api/v1/schedules/x/run')).toBe('admin');
    const input = { text: 'Check it', cwd: work, time: '08:00', days: [1], mode: 'plan' };
    const { schedule } = (await call('POST', '', input)).json;
    expect(schedule).toMatchObject({ ...input, on: true, model: null });
    expect((await call('POST', '', { ...input, cwd: '/nope' })).json.key).toBe('msg.noFolder');
    expect((await call('PATCH', `/${schedule.id}`, { on: false })).json.schedule.on).toBe(false);
    expect((await call('POST', `/${schedule.id}/run`)).json.schedule.last.chat).toBeTruthy();
    await expect.poll(async () => (await call('GET')).json.schedules[0].state).toBe('done');
    expect((await call('DELETE', `/${schedule.id}`)).status).toBe(200);
    expect((await call('DELETE', `/${schedule.id}`)).status).toBe(404);
  } finally {
    await server.close();
  }
});
