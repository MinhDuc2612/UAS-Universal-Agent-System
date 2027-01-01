/**
 * UAS — Scheduled tasks: "every morning at 8, check my project".
 *
 * Each run is a normal new chat, so the approval mode, the policy and the budget hold as always. A question
 * that nobody answers is a no after ten minutes (`ApprovalQueue`). Times are the local time of this computer.
 * UAS must run: a time that passed while it was off, or while the computer slept, is made up for once.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import type { StorageBackend } from '../../runtime/storage/index.js';
import type { AuditLog } from '../../security/audit-log.js';
import { PlainError } from '../messages/plain.js';
import { SCHEDULE_MODES, type Schedule, type ScheduleRow } from './contract.js';
import type { ChatEngine } from './engine.js';
import { ChatError } from './error.js';

const STORED = 'schedules';
const MOST = 50;
/** A time that passed longer ago than this is left out: at 7 in the morning nobody wants the 8 o'clock run of yesterday. */
const LATE_MS = 12 * 3_600_000;
const FieldsSchema = z.object({
  text: z.string().trim().min(1).max(10_000),
  cwd: z.string().trim().min(1).max(4_000),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  days: z
    .array(z.number().int().min(0).max(6))
    .min(1)
    .max(7)
    .transform((days) => [...new Set(days)].sort()),
  mode: z.enum(SCHEDULE_MODES),
  model: z.string().min(1).max(500).nullable(),
  on: z.boolean(),
});
const NewSchema = FieldsSchema.partial({ model: true, on: true });
const PatchSchema = FieldsSchema.partial();

/** The newest time of `s` that has come and is not done with. */
export function dueAt(s: Pick<Schedule, 'time' | 'days' | 'since'>, now: number): number | undefined {
  const [hour = 0, minute = 0] = s.time.split(':').map(Number);
  const today = new Date(now);
  for (const back of [0, 1]) {
    const at = new Date(today.getFullYear(), today.getMonth(), today.getDate() - back, hour, minute);
    const ms = at.getTime();
    if (ms <= now && ms > s.since && now - ms <= LATE_MS && s.days.includes(at.getDay())) return ms;
  }
  return undefined;
}

export class Schedules {
  constructor(
    private readonly storage: StorageBackend,
    private readonly audit: AuditLog,
    /** Made only when it is needed. */
    private readonly engine: () => ChatEngine | undefined,
    private readonly now: () => number = Date.now
  ) {}

  private all(): readonly Schedule[] {
    return this.storage.get<readonly Schedule[]>(STORED) ?? [];
  }
  private one(id: string): Schedule {
    const found = this.all().find((s) => s.id === id);
    if (found === undefined) throw new ChatError('missing', 'msg.scheduleGone');
    return found;
  }
  private save(next: Schedule): Schedule {
    this.storage.set(
      STORED,
      this.all().map((s) => (s.id === next.id ? next : s))
    );
    return next;
  }

  list(): ScheduleRow[] {
    return this.all().map((s) => {
      const { chat: id, ...rest } = s.last ?? {};
      if (id === undefined) return s;
      const engine = this.engine();
      if (engine?.has(id) !== true) return { ...s, last: rest as NonNullable<Schedule['last']> };
      const chat = engine.view(id);
      const state = chat.state === 'waiting' ? 'waiting' : chat.turns.at(-1)?.state;
      return state === undefined ? s : { ...s, state };
    });
  }

  add(input: unknown): Schedule {
    const fields = parse(NewSchema, input);
    if (this.all().length >= MOST) throw new ChatError('input', 'msg.invalid', {}, `${MOST} at most`);
    const made: Schedule = {
      ...fields,
      model: fields.model ?? null,
      on: fields.on ?? true,
      cwd: folder(fields.cwd),
      id: randomUUID(),
      since: this.now(),
    };
    this.storage.set(STORED, [...this.all(), made]);
    return made;
  }

  patch(id: string, input: unknown): Schedule {
    const old = this.one(id);
    const change = parse(PatchSchema, input);
    return this.save({
      ...old,
      ...(Object.fromEntries(Object.entries(change).filter(([, v]) => v !== undefined)) as Partial<Schedule>),
      ...(change.cwd !== undefined ? { cwd: folder(change.cwd) } : {}),
      // Turned on at 9, or moved to 8 at 9: the first run is the next one, not at once.
      since: this.now(),
    });
  }

  remove(id: string): void {
    this.one(id);
    this.storage.set(
      STORED,
      this.all().filter((s) => s.id !== id)
    );
  }

  /** Start it now. A run that cannot start says why in `last`. */
  async run(id: string): Promise<Schedule> {
    const at = this.now();
    // First: a crash in the run must not start it again and again.
    const s = this.save({ ...this.one(id), since: at, last: { at } });
    let last: NonNullable<Schedule['last']>;
    try {
      const engine = this.engine();
      if (engine === undefined) throw new Error('Chats are off here');
      const chat = engine.create({ cwd: s.cwd, mode: s.mode, ...(s.model !== null ? { model: s.model } : {}) });
      try {
        await engine.send(chat.id, { text: s.text });
      } catch (err) {
        engine.remove(chat.id); // an empty chat helps nobody
        throw err;
      }
      last = { at, chat: chat.id };
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      last = { at, problem: { text, ...(err instanceof PlainError ? { key: err.key } : {}) } };
    }
    this.audit.record({
      actor: 'schedule',
      action: 'schedule.run',
      target: s.cwd,
      outcome: last.problem === undefined ? 'ok' : 'failed',
    });
    // Changed or deleted while it started: keep that.
    const now = this.all().find((x) => x.id === id);
    return now === undefined ? { ...s, last } : this.save({ ...now, last });
  }

  /** Start everything whose time has come. */
  async tick(): Promise<void> {
    for (const s of this.all()) if (s.on && dueAt(s, this.now()) !== undefined) await this.run(s.id);
  }
}

function parse<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const got = schema.safeParse(input);
  if (!got.success) throw new ChatError('input', 'msg.invalid', {}, z.prettifyError(got.error));
  return got.data;
}

function folder(given: string): string {
  const typed = given.replace(/^(['"])(.*)\1$/, '$2'); // "Copy as path" of Windows puts quotes around it
  const path = /^~(?=$|[/\\])/.test(typed) ? join(homedir(), typed.slice(1)) : typed;
  if (!isAbsolute(path) || !existsSync(path) || !statSync(path).isDirectory())
    throw new ChatError('input', 'msg.noFolder');
  return realpathSync.native(path);
}
