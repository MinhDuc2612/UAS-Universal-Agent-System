import { useCallback, useEffect, useRef, useState } from 'react';
import { applyEvent, type ChatSummary, type ChatView as Chat } from '../../../src/control/chat/contract';
import { api, ApiError, type ServiceEvent } from '../api/client';
import type { CostInfo, HardwareInfo, SettingsInfo } from '../api/types';
import { limitLine } from '../components/Agents';
import { Markdown } from '../components/Markdown';
import { tellDesktop } from '../desktop';
import { useI18n, type MessageKey } from '../i18n';
import { autoLine } from './StoreView';
import { explain } from '../i18n/explain';
import { money, planOf, Question } from './ChatView';
import { resources } from './ResourcesCard';

interface Alert {
  readonly at: number;
  readonly chatId: string;
  readonly text: string;
  readonly bad: boolean;
}
type Row = Pick<ChatSummary, 'id' | 'title' | 'state' | 'mode' | 'costUsd' | 'updatedAt'> & {
  readonly model?: string | undefined;
};
const MAX_ALERTS = 10;
/** False for a chat that does not exist any more; any other problem goes on. */
const gone = (e: unknown): false => {
  if (e instanceof ApiError && e.status === 404) return false;
  throw e;
};
const RANK = { waiting: 0, working: 1, idle: 2 };

/**
 * The notch: a small bar on top of the screen while the desktop app is hidden.
 * Closed, it says what UAS does. Open, it answers questions and takes a quick one from you.
 */
export function Notch() {
  const { t, locale } = useI18n();
  const [settings, setSettings] = useState<SettingsInfo>();
  const [rows, setRows] = useState<readonly Row[]>([]);
  const [alerts, setAlerts] = useState<readonly Alert[]>([]);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [quick, setQuick] = useState<string>();
  const [text, setText] = useState('');
  const [problem, setProblem] = useState('');
  const [chat, setChat] = useState<Chat>();
  const [cost, setCost] = useState<CostInfo>();
  const [hardware, setHardware] = useState<HardwareInfo>();
  const panel = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);

  const active = rows.filter((r) => r.state !== 'idle').sort((a, b) => RANK[a.state] - RANK[b.state]);
  // The chat in front: the one that waits for you, else one that works, else your quick question.
  const front = active[0] ?? rows.find((r) => r.id === quick);
  const frontId = front?.id;
  const has = (item: string): boolean => settings?.notch.show.includes(item) ?? false;
  const state = active[0]?.state ?? (failed ? 'failed' : 'idle');
  // Nothing runs: the newest sessions, so the notch takes you back to one.
  const recent =
    active.length > 0
      ? []
      : rows
          .filter((r) => r.title)
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, 2);
  const listed = active.length > 0 ? active : recent;

  const loadSettings = useCallback(() => void api.settings().then(setSettings, () => {}), []);
  useEffect(loadSettings, [loadSettings, open]);
  const seen = useRef(new Map<string, Row['state']>());
  /** Counts the events, to know when a list is older than the news. */
  const news = useRef(0);
  const loadChats = useCallback((): void => {
    const before = news.current;
    void api.chats().then(
      ({ chats }) => {
        // Something changed while the list was on its way: an old list would hide a chat that waits for you.
        if (news.current !== before) return loadChats();
        for (const c of chats) seen.current.set(c.id, c.state);
        setRows(chats);
      },
      () => {}
    );
  }, []);
  useEffect(loadChats, [loadChats]);
  // The app keeps the spot only while it runs: tell it where the user put the bar.
  const at = settings?.notch.at;
  const spot = at ? `${at.x},${at.y}` : '';
  const loaded = settings !== undefined;
  useEffect(() => {
    if (loaded) tellDesktop('place', { at: spot });
  }, [loaded, spot]);
  useEffect(() => {
    const moved = (e: Event): void => {
      const [x, y] = (e as CustomEvent<[number, number]>).detail;
      void api.saveSettings({ notch: { at: { x, y } } }).catch(() => {});
    };
    window.addEventListener('uas-moved', moved);
    return () => window.removeEventListener('uas-moved', moved);
  }, []);
  /** A press on the bar, open or closed: a drag once it moves, else a click. */
  const press = useRef<{ x: number; y: number; moved: boolean }>(undefined);

  /** The newest texts, for the event handler that lives as long as the window. */
  const say = useRef(t);
  say.current = t;
  const alert = useCallback((chatId: string, key: MessageKey, title: string): void => {
    const bad = key === 'notch.failed';
    if (bad) setFailed(true);
    const one = { at: Date.now(), chatId, text: say.current(key, { name: title || 'UAS' }), bad };
    setAlerts((list) => [one, ...list].slice(0, MAX_ALERTS));
  }, []);

  useEffect(() => {
    const stop = new AbortController();
    const onEvent = (e: ServiceEvent): void => {
      if (e.type === 'limit.warning' && e.limit !== undefined) {
        const one = { at: Date.now(), chatId: '', text: limitLine(e.limit, say.current), bad: false };
        return setAlerts((list) => [one, ...list].slice(0, MAX_ALERTS));
      }
      if (e.type === 'store.auto' && e.store !== undefined) {
        const one = { at: Date.now(), chatId: '', text: autoLine(e.store, say.current), bad: false };
        return setAlerts((list) => [one, ...list].slice(0, MAX_ALERTS));
      }
      if (e.type.startsWith('chat.')) news.current += 1;
      if (e.type === 'chat.removed') return setRows((list) => list.filter((r) => r.id !== e.chatId));
      if (e.type !== 'chat.status' || e.chatId === undefined || e.status === undefined) return;
      const id = e.chatId;
      const before = seen.current.get(id);
      seen.current.set(id, e.status);
      const row = {
        id,
        title: e.title ?? '',
        state: e.status,
        mode: e.mode ?? '',
        model: e.model,
        costUsd: e.costUsd ?? 0,
        updatedAt: Date.now(), // an event is news from now
      };
      setRows((list) => [row, ...list.filter((r) => r.id !== id)]);
      if (e.status === before) return;
      if (e.status === 'waiting') alert(id, 'notch.waiting', row.title);
      if (e.status !== 'idle' || before === undefined || before === 'idle') return;
      // It stopped: did it work? The summary does not say.
      void api.chat(id).then(
        ({ chat: c }) => alert(id, c.turns.at(-1)?.problem === undefined ? 'notch.done' : 'notch.failed', row.title),
        () => {}
      );
    };
    // At each connection: a chat that worked when UAS stopped does not work any more.
    void api.eventsFollow(onEvent, stop.signal, loadChats);
    return () => stop.abort();
  }, [alert, loadChats]);

  // Everything about the chat in front: its questions, its plan and its answer.
  useEffect(() => {
    setChat(undefined);
    if (frontId === undefined) return;
    const stop = new AbortController();
    void api.chatFollow(frontId, (event) => setChat((c) => applyEvent(c, event)), stop.signal);
    return () => stop.abort();
  }, [frontId]);

  const bar = settings?.notch.bar ?? 'both';
  // Numbers only while somebody looks: the open panel, or the closed bar while nothing runs.
  const looks = (open && (has('resources') || has('limits'))) || (active.length === 0 && bar !== 'session');
  useEffect(() => {
    if (!looks) return;
    const read = (): void => {
      void api.cost().then(setCost, () => {});
      void api.hardware().then(setHardware, () => {}); // GPU use changes too
    };
    read();
    const timer = setInterval(read, 5000);
    return () => clearInterval(timer);
  }, [looks]);

  // The window is as tall as the open panel.
  useEffect(() => {
    if (!open) return tellDesktop('close');
    const box = panel.current!;
    const size = (): void => tellDesktop('open', { height: Math.ceil(box.scrollHeight) });
    size();
    if (typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(size);
    for (const child of box.children) watch.observe(child);
    return () => watch.disconnect();
  }, [open, chat?.approvals.length, alerts.length, rows.length, settings, cost, hardware]);

  useEffect(() => {
    document.documentElement.classList.add('notch');
    const ask = (): void => {
      setOpen(true);
      requestAnimationFrame(() => input.current?.focus());
    };
    const close = (): void => setOpen(false);
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('uas-ask', ask);
    window.addEventListener('uas-close', close);
    window.addEventListener('blur', close);
    window.addEventListener('keydown', onKey);
    return () => {
      document.documentElement.classList.remove('notch');
      window.removeEventListener('uas-ask', ask);
      window.removeEventListener('uas-close', close);
      window.removeEventListener('blur', close);
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  const act = async (work: () => Promise<unknown>): Promise<void> => {
    setProblem('');
    try {
      await work();
    } catch (e) {
      setProblem(explain(e, 'notch', locale).text);
    }
  };
  const send = (): Promise<void> =>
    act(async () => {
      const words = text.trim();
      if (words === '') return;
      const ask = async (id: string): Promise<void> => {
        await api.chatSend(id, { text: words, files: [] });
        setQuick(id);
      };
      setText('');
      try {
        // The chat of the last question may be deleted by now: then a new one.
        const old = quick === undefined ? false : await ask(quick).then(() => true, gone);
        if (!old) await ask((await api.chatCreate({})).chat.id);
      } catch (e) {
        setText((typed) => typed || words); // not sent: the question stays in the box
        throw e;
      }
    });
  const setMode = (mode: string): Promise<void> =>
    act(async () => {
      if (frontId !== undefined) await api.chatPatch(frontId, { mode });
      else {
        await api.saveSettings({ defaultMode: mode });
        loadSettings();
      }
    });

  const mode = chat?.mode ?? front?.mode ?? settings?.defaultMode ?? 'ask';
  const plan = chat === undefined ? [] : planOf(chat);
  const answer = chat?.id === quick ? chat?.turns.at(-1) : undefined;
  const words = answer?.items.filter((i) => i.type === 'text').at(-1);
  const usd = (n: number): string => `$${n.toFixed(2)}`;
  // The closed bar while nothing runs, as the user chose (Settings › Notch).
  const topPlan = cost?.plans?.filter((p) => p.id !== 'budget').sort((a, b) => b.pct - a.pct)[0];
  const usage =
    cost === undefined
      ? undefined
      : topPlan !== undefined
        ? `${topPlan.name} ${topPlan.pct}%`
        : cost.limits.maxCostUsd === undefined
          ? usd(cost.used.costUsd)
          : `${usd(cost.used.costUsd)} / ${usd(cost.limits.maxCostUsd)}`;
  // The numbers the user picked (Settings › Notch), in that order; the first GPU only.
  const cells = hardware === undefined ? [] : resources(hardware, t);
  const computer =
    hardware === undefined
      ? undefined
      : (settings?.notch.metrics ?? ['cpu', 'ram', 'gpu'])
          .flatMap((id) => cells.filter((r) => r.id === id && r.short !== '—').slice(0, 1))
          .map((r) => `${r.k} ${r.short}`)
          .join(' · ');
  const idle = failed ? undefined : bar === 'session' ? recent[0]?.title : bar === 'limits' ? usage : computer;
  const idleEnd = bar === 'both' && front === undefined ? usage : undefined;
  const label = t(
    state === 'waiting'
      ? 'chat.waiting'
      : state === 'working'
        ? 'chat.running'
        : state === 'failed'
          ? 'msg.unknown'
          : 'notch.ready',
    { step: 'UAS' }
  );

  return (
    <main className="notch-window">
      <button
        className="notch-bar"
        aria-expanded={open}
        aria-label={`UAS: ${active.length > 0 ? (front?.title ?? '') : [idle, idleEnd].filter(Boolean).join(' ')} ${label}`}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          press.current = { x: e.screenX, y: e.screenY, moved: false };
          // On the whole page: the bar may slip from under the pointer while the window follows it.
          const up = (): void => void (press.current?.moved && tellDesktop('drop'));
          window.addEventListener('pointerup', up, { once: true });
        }}
        onPointerMove={(e) => {
          const p = press.current;
          if (p === undefined || p.moved || Math.hypot(e.screenX - p.x, e.screenY - p.y) < 5) return;
          p.moved = true;
          tellDesktop('drag');
        }}
        onClick={() => {
          const dragged = press.current?.moved === true;
          press.current = undefined;
          if (dragged) return;
          setOpen(!open);
          setFailed(false);
        }}
      >
        <span className="notch-wing">
          <span className={`notch-dot ${state}`} aria-hidden="true" />
          {active.length > 0
            ? has('status') && (
                <span className="ellipsis" dir="auto">
                  {front!.title || 'UAS'}
                </span>
              )
            : (idle !== undefined || has('status')) && (
                // Idle: what the user chose says more than "Ready"; dim, so it does not look busy.
                <span className={idle !== undefined ? 'ellipsis faint' : 'ellipsis'} dir="auto">
                  {idle ?? label}
                </span>
              )}
        </span>
        <span className="notch-camera" />
        <span className="notch-wing end">
          {has('status') && front && (
            <>
              <span className="ellipsis" dir="ltr" title={front.model}>
                {front.model}
              </span>
              <span dir="ltr">{money(front.costUsd)}</span>
            </>
          )}
          {plan.length > 0 && active.length > 0 && (
            <span>
              {plan.filter((s) => s.done).length}/{plan.length}
            </span>
          )}
          {idleEnd !== undefined && (
            <span className="ellipsis faint" dir="ltr">
              {idleEnd}
            </span>
          )}
          {mode !== 'ask' && <span className="notch-mode">{t(`setup.${mode}` as MessageKey)}</span>}
        </span>
      </button>

      {open && (
        <div className="notch-panel" ref={panel}>
          {problem !== '' && (
            <p className="error" role="alert">
              {problem}
            </p>
          )}
          {has('approvals') &&
            chat?.approvals.map((card) => (
              <Question
                key={card.id}
                card={card}
                onAnswer={(decision) => void act(() => api.chatAnswer(chat.id, card.id, decision))}
              />
            ))}
          {has('status') && listed.length > 0 && (
            <ul className="notch-rows">
              {listed.map((r) => (
                <li key={r.id}>
                  <button onClick={() => tellDesktop('app', { chat: r.id })} title={t('notch.open')}>
                    <span className={`notch-dot ${r.state}`} aria-hidden="true" />
                    <span className="ellipsis" dir="auto">
                      {r.title || 'UAS'}
                    </span>
                    <span className="faint ellipsis" dir="ltr">
                      {r.model}
                    </span>
                    <span className="faint">{money(r.costUsd)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {has('quickAsk') && (
            <section aria-label={t('notch.quickAsk')}>
              {answer !== undefined && (
                <div className="notch-answer" aria-live="polite">
                  <p className="dim" dir="auto">
                    {answer.text}
                  </p>
                  {words?.type === 'text' ? <Markdown text={words.text} /> : answer.state === 'running' && <p>…</p>}
                  {answer.problem !== undefined && <p className="error">{answer.problem.text}</p>}
                  <button className="link-btn acc" onClick={() => tellDesktop('app', { chat: quick! })}>
                    {t('notch.open')}
                  </button>
                </div>
              )}
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void send();
                }}
              >
                <input
                  ref={input}
                  value={text}
                  dir="auto"
                  aria-label={t('notch.quickAsk')}
                  placeholder={t('notch.quickAsk')}
                  onChange={(e) => setText(e.target.value)}
                />
              </form>
            </section>
          )}
          {has('alerts') && alerts.length > 0 && (
            <section aria-label={t('notch.alerts')}>
              <h2 className="sec-title">{t('notch.alerts')}</h2>
              <ul className="notch-rows">
                {alerts.map((a) => (
                  <li key={`${a.at}${a.chatId}`}>
                    <button onClick={() => tellDesktop('app', a.chatId === '' ? {} : { chat: a.chatId })}>
                      <span className="faint">{new Date(a.at).toTimeString().slice(0, 5)}</span>
                      <span className={a.bad ? 'error ellipsis' : 'ellipsis'} dir="auto">
                        {a.text}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {(has('limits') || has('resources')) && (
            <dl className="notch-facts">
              {has('limits') && cost !== undefined && (
                <div>
                  <dt>{t('notch.limits')}</dt>
                  <dd>
                    {cost.limits.maxCostUsd === undefined
                      ? `${usd(cost.used.costUsd)} · ${t('notch.noLimits')}`
                      : `${usd(cost.used.costUsd)} / ${usd(cost.limits.maxCostUsd)}`}
                  </dd>
                </div>
              )}
              {has('limits') &&
                cost?.plans
                  ?.filter((p) => p.id !== 'budget')
                  .map((p) => (
                    <div key={p.id}>
                      <dt>{p.name}</dt>
                      <dd>
                        {p.pct}%{p.resetsAt !== undefined && ` · ${new Date(p.resetsAt).toLocaleDateString()}`}
                      </dd>
                    </div>
                  ))}
              {has('resources') &&
                hardware !== undefined &&
                resources(hardware, t).map((r, i) => (
                  <div key={r.id + i}>
                    <dt>{r.k}</dt>
                    <dd dir="ltr">{r.v}</dd>
                  </div>
                ))}
            </dl>
          )}
          <div className="notch-foot">
            {has('modeSwitch') && settings !== undefined && (
              <select aria-label={t('notch.modeSwitch')} value={mode} onChange={(e) => void setMode(e.target.value)}>
                {[...new Set([...settings.modes, mode])].map((m) => (
                  <option key={m} value={m}>
                    {t(`setup.${m}` as MessageKey)}
                  </option>
                ))}
              </select>
            )}
            <button
              className="link-btn acc"
              onClick={() => tellDesktop('app', frontId === undefined ? {} : { chat: frontId })}
            >
              {t('notch.open')}
            </button>
          </div>
        </div>
      )}
    </main>
  );
}
