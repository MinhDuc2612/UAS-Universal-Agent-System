import { useEffect, useState } from 'react';
import { SCHEDULE_MODES, type ScheduleInput, type ScheduleRow } from '../../../src/control/chat/contract';
import { modeText } from '../../../src/control/modes';
import { api } from '../api/client';
import type { ModelInfo } from '../api/types';
import { lockedProps } from '../components/gate';
import type { ConnectionState } from '../hooks/useConnection';
import { errText, usePoll } from '../hooks/usePoll';
import { isMessageKey, useI18n } from '../i18n';
import { StateBadge } from './MonitorView';

const LIVE_MS = 3000;
const DAILY = [0, 1, 2, 3, 4, 5, 6];
const WEEKDAYS = [1, 2, 3, 4, 5];
/** Monday first. */
const ORDER = [1, 2, 3, 4, 5, 6, 0];

/** "Monday" in the language of the page. 2026-12-20 is a Sunday. */
const dayName = (locale: string, day: number): string =>
  new Intl.DateTimeFormat(locale, { weekday: 'long' }).format(new Date(2026, 11, 20 + day));
const clock = (locale: string, time: string): string =>
  new Intl.DateTimeFormat(locale, { timeStyle: 'short' }).format(new Date(`2026-12-20T${time}`));

/** The scheduled tasks: what, where, when, how the last run went. Each run is a normal chat. */
export function SchedulesView({ connection, onOpen }: { connection: ConnectionState; onOpen: (chat: string) => void }) {
  const [rows, setRows] = useState<readonly ScheduleRow[] | null>(null);
  const [models, setModels] = useState<readonly ModelInfo[]>([]);
  const [folders, setFolders] = useState<readonly string[]>([]);
  const [error, setError] = useState<string | null>(null);
  /** The open form. Without `id` it is a new task. */
  const [form, setForm] = useState<(ScheduleInput & { id?: string }) | null>(null);
  const [saving, setSaving] = useState(false);
  const { t, locale } = useI18n();
  const locked = lockedProps(connection, t);

  const load = (): void => {
    api.schedules().then(
      (r) => setRows(r.schedules),
      (e: unknown) => {
        if (rows === null) setError(errText(e)); // later, the top of the page says it
      }
    );
  };
  usePoll(load, LIVE_MS, connection === 'connected');
  useEffect(() => {
    // Both only fill lists to choose from.
    api.models().then(
      (r) => setModels(r.models),
      () => {}
    );
    api.chats().then(
      (r) => setFolders([...new Set(r.chats.map((c) => c.cwd))]),
      () => {}
    );
  }, []);

  async function act(what: () => Promise<unknown>): Promise<void> {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      await what();
      setForm(null);
    } catch (e) {
      setError(errText(e));
    } finally {
      setSaving(false);
      load();
    }
  }

  const daysText = (days: readonly number[]): string =>
    days.length === 7
      ? t('schedules.daily')
      : String(days) === String(WEEKDAYS)
        ? t('schedules.weekdays')
        : new Intl.ListFormat(locale, { type: 'unit' }).format(
            ORDER.filter((d) => days.includes(d)).map((d) => dayName(locale, d))
          );
  const choices = [DAILY, WEEKDAYS, ...ORDER.map((d) => [d])];
  const set = (change: Partial<ScheduleInput>): void => setForm((old) => (old === null ? old : { ...old, ...change }));

  return (
    <section className="sec" aria-label={t('nav.schedules')}>
      <div className="sec-head">
        <h2 className="sec-title">{t('nav.schedules')}</h2>
        <div className="sec-tools">
          {rows !== null && <span className="count">{rows.length}</span>}
          <button
            className="link-btn acc"
            aria-expanded={form !== null && form.id === undefined}
            onClick={() =>
              setForm(
                form !== null
                  ? null
                  : { text: '', cwd: folders[0] ?? '', time: '08:00', days: DAILY, mode: 'auto', model: null }
              )
            }
          >
            + {t('schedules.new')}
          </button>
        </div>
      </div>
      <p className="line dim small">{t('schedules.about')}</p>
      {error !== null && (
        <p className="line error" role="alert">
          {error}
        </p>
      )}

      {form !== null && (
        <form
          className="editor"
          aria-label={form.id === undefined ? t('schedules.new') : t('agentsView.edit')}
          onSubmit={(e) => {
            e.preventDefault();
            const { id, ...input } = form;
            void act(() => (id === undefined ? api.scheduleAdd(input) : api.schedulePatch(id, input)));
          }}
        >
          <div className="field">
            <label htmlFor="sc-text">{t('schedules.what')}</label>
            <textarea
              id="sc-text"
              rows={3}
              required
              autoFocus
              dir="auto"
              value={form.text}
              placeholder={t('schedules.example')}
              onChange={(e) => set({ text: e.target.value })}
            />
          </div>
          <div className="form">
            <div className="field">
              <label htmlFor="sc-time">{t('schedules.time')}</label>
              <input
                id="sc-time"
                type="time"
                required
                value={form.time}
                onChange={(e) => set({ time: e.target.value.slice(0, 5) })}
              />
            </div>
            <div className="field">
              <label htmlFor="sc-days">{t('schedules.days')}</label>
              <select
                id="sc-days"
                value={String(form.days)}
                onChange={(e) => set({ days: e.target.value.split(',').map(Number) })}
              >
                {/* Days that came through the API can be any mix. */}
                {!choices.some((c) => String(c) === String(form.days)) && (
                  <option value={String(form.days)}>{daysText(form.days)}</option>
                )}
                {choices.map((c) => (
                  <option key={String(c)} value={String(c)}>
                    {daysText(c)}
                  </option>
                ))}
              </select>
            </div>
            <div className="field grow-field">
              <label htmlFor="sc-folder">{t('chat.folder')}</label>
              <input
                id="sc-folder"
                className="mono"
                dir="ltr"
                required
                list="sc-folders"
                placeholder="~/my-project"
                value={form.cwd}
                onChange={(e) => set({ cwd: e.target.value })}
              />
              <datalist id="sc-folders">
                {folders.map((f) => (
                  <option key={f} value={f} />
                ))}
              </datalist>
            </div>
            <div className="field">
              <label htmlFor="sc-mode">{t('settings.safety')}</label>
              <select
                id="sc-mode"
                value={form.mode}
                onChange={(e) => set({ mode: e.target.value as ScheduleInput['mode'] })}
              >
                {SCHEDULE_MODES.map((m) => (
                  <option key={m} value={m}>
                    {t(modeText(m).label)}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor="sc-model">{t('agentsView.modelOptional')}</label>
              <select id="sc-model" value={form.model ?? ''} onChange={(e) => set({ model: e.target.value || null })}>
                <option value="">{t('agentsView.default')}</option>
                {form.model !== null && !models.some((m) => m.id === form.model) && <option>{form.model}</option>}
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <p className="dim small">
            {t(modeText(form.mode).hint)} {t('schedules.unattended')}
          </p>
          <div className="actions">
            {form.id !== undefined && (
              <button
                type="button"
                className="link-btn risk"
                {...locked}
                onClick={() => void act(() => api.scheduleRemove(form.id!))}
              >
                {t('agentsView.delete')}
              </button>
            )}
            <button type="button" className="link-btn push" onClick={() => setForm(null)}>
              {t('agentsView.cancel')}
            </button>
            <button className="btn primary" {...locked} disabled={locked.disabled || saving}>
              {t('general.save')}
            </button>
          </div>
        </form>
      )}

      {rows === null ? (
        error === null && <p className="line empty">{t('workflowsView.loading')}</p>
      ) : rows.length === 0 ? (
        <p className="line empty">{t('schedules.none')}</p>
      ) : (
        <div className="grid-table">
          {rows.map((s) => (
            <div key={s.id} className="grow sched-row">
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={s.on}
                  {...locked}
                  aria-label={`${t('schedules.on')}: ${s.text}`}
                  onChange={(e) => void act(() => api.schedulePatch(s.id, { on: e.target.checked }))}
                />
              </label>
              <span className="ellipsis">
                <span className="name" dir="auto" title={s.text}>
                  {s.text}
                </span>
                <span className="sub mono" title={s.cwd}>
                  <bdi>{s.cwd}</bdi>
                </span>
              </span>
              <span>
                {clock(locale, s.time)}
                <span className="sub">{daysText(s.days)}</span>
              </span>
              <span>
                {s.last?.problem !== undefined ? (
                  <span className="risk">
                    {isMessageKey(s.last.problem.key) ? t(s.last.problem.key) : s.last.problem.text}
                  </span>
                ) : s.last?.chat !== undefined ? (
                  <button className="link-btn sched-state" onClick={() => onOpen(s.last!.chat!)}>
                    <StateBadge state={s.state ?? 'running'} />
                  </button>
                ) : null}
                <span className="sub">
                  {t('schedules.last')}:{' '}
                  {s.last === undefined
                    ? t('schedules.never')
                    : new Intl.DateTimeFormat(locale, {
                        weekday: 'short',
                        hour: 'numeric',
                        minute: '2-digit',
                      }).format(s.last.at)}
                </span>
              </span>
              <button
                className="link-btn"
                {...locked}
                aria-label={`${t('agentsView.edit')}: ${s.text}`}
                onClick={() => {
                  const { id, text, cwd, time, days, mode, model } = s;
                  setForm({ id, text, cwd, time, days, mode, model });
                }}
              >
                {t('agentsView.edit')}
              </button>
              <button
                className="row-btn"
                {...locked}
                aria-label={`${t('schedules.run')}: ${s.text}`}
                onClick={() => void act(() => api.scheduleRun(s.id))}
              >
                {t('schedules.run')}
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
