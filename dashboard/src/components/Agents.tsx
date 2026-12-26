import RunCheck, { type RunCheckStatus } from './RunCheck';
import { QueueItem, QueueSection } from './ai-elements/queue';
/** Agents that work at once for one chat (Phase 7g): the board, the dialog that starts them, and what may help. */
import { useEffect, useRef, useState } from 'react';
import {
  roleText,
  type AgentPlan,
  type AgentPreset,
  type AgentRow,
  type FileChange,
  type LimitRow,
  type Offer,
} from '../../../src/control/chat/contract';
import { modeText } from '../../../src/control/modes';
import { useT, type MessageKey } from '../i18n';

type T = ReturnType<typeof useT>;
export function roleName(role: string, t: T): string {
  const text = roleText(role);
  return text === undefined ? role : t(text.key, text.values);
}
export function limitLine(limit: LimitRow, t: T): string {
  const near = t('limit.near', { name: limit.id === 'budget' ? t('limit.budget') : limit.name, pct: limit.pct });
  return limit.resetsAt === undefined
    ? near
    : `${near} ${t('limit.resets', { when: new Date(limit.resetsAt).toLocaleString() })}`;
}

const STATE: Readonly<
  Record<AgentRow['state'], { readonly mark: RunCheckStatus; readonly label: MessageKey; readonly cls: string }>
> = {
  queued: { mark: 'queued', label: 'agents.queued', cls: 'dim' },
  working: { mark: 'running', label: 'chat.running', cls: 'acc' },
  waiting: { mark: 'queued', label: 'chat.waiting', cls: 'warn' },
  idle: { mark: 'done', label: 'store.added', cls: 'dim' },
  done: { mark: 'done', label: 'status.fixed', cls: 'ok' },
  failed: { mark: 'error', label: 'chat.stopped', cls: 'err' },
};
const money = (usd: number): string => (usd === 0 ? '$0' : usd < 0.01 ? '<$0.01' : `$${usd.toFixed(2)}`);

export function AgentBoard({
  agents,
  busy,
  onOpen,
  onMerge,
  onStop,
}: {
  agents: readonly AgentRow[];
  busy: boolean;
  onOpen: (id: string) => void;
  onMerge: (agent: AgentRow) => void;
  onStop: (id: string) => void;
}) {
  const t = useT();
  if (agents.length === 0) return null;
  const active = agents.some((a) => a.state === 'working' || a.state === 'waiting');
  return (
    <details className="agents" open={active || agents.some((a) => a.files > 0)}>
      <summary>
        {t('nav.agents')} ({agents.length})
      </summary>
      <QueueSection>
        {agents.map((a) => {
          const s = STATE[a.state];
          const name = roleName(a.role, t);
          return (
            <QueueItem key={a.id}>
              <span className={s.cls} aria-hidden="true">
                <RunCheck status={s.mark} />
              </span>
              <button className="link-btn agents-name" onClick={() => onOpen(a.id)} dir="auto">
                {name}
              </button>
              <span className="dim small">{a.merged ? t('agents.merged') : a.state === 'done' ? '' : t(s.label)}</span>
              <span className="mono faint ellipsis" dir="ltr">
                {a.model}
              </span>
              <span className="mono faint">{money(a.costUsd)}</span>
              {(a.state === 'working' || a.state === 'waiting') && (
                <button className="row-btn" aria-label={`${t('chat.stop')}: ${name}`} onClick={() => onStop(a.id)}>
                  {t('chat.stop')}
                </button>
              )}
              {a.files > 0 && (
                <button
                  className="row-btn on"
                  disabled={busy}
                  aria-label={`${t('agents.merge')}: ${name}`}
                  onClick={() => onMerge(a)}
                >
                  {t('agents.merge')}
                </button>
              )}
            </QueueItem>
          );
        })}
      </QueueSection>
    </details>
  );
}

const TEAMS: readonly (readonly [AgentPreset, MessageKey])[] = [
  ['tries', 'agents.tries'],
  ['plan-code-review', 'agents.planCode'],
  ['angles', 'agents.angles'],
  ['custom', 'agents.custom'],
];
const MODES = ['auto-edit', 'auto', 'ask', 'plan', 'full-auto'] as const;
interface Member {
  role: string;
  model: string;
  mode: string;
}

/** What they should do, which team, and for an own team: a role, a model and a mode for each. */
export function RunAgents({
  task: first,
  models,
  model,
  count: usual,
  onStart,
  onClose,
}: {
  task: string;
  models: readonly string[];
  model: string | undefined;
  /** `agents.maxParallel` in the settings. */
  count: number;
  onStart: (plan: AgentPlan) => void;
  onClose: () => void;
}) {
  const t = useT();
  const dialog = useRef<HTMLDialogElement>(null);
  const [task, setTask] = useState(first);
  const [preset, setPreset] = useState<AgentPreset>('tries');
  const [count, setCount] = useState(usual);
  const [mode, setMode] = useState('auto-edit');
  const [members, setMembers] = useState<readonly Member[]>([]);
  useEffect(() => {
    const el = dialog.current!;
    if (typeof el.showModal === 'function') el.showModal();
    else el.setAttribute('open', '');
  }, []);
  const team = Array.from({ length: count }, (_, i) => members[i] ?? { role: '', model: model ?? '', mode });
  const change = (at: number, part: Partial<Member>): void =>
    setMembers(team.map((m, i) => (i === at ? { ...m, ...part } : m)));
  const modes = (value: string, set: (mode: string) => void, label: string) => (
    <select aria-label={label} value={value} onChange={(e) => set(e.target.value)}>
      {MODES.map((m) => (
        <option key={m} value={m}>
          {t(modeText(m).label)}
        </option>
      ))}
    </select>
  );
  return (
    <dialog ref={dialog} className="cmdk run-agents" aria-label={t('agents.run')} onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (task.trim() === '') return;
          onStart({
            task,
            preset,
            ...(preset === 'tries' ? { count } : {}),
            ...(preset === 'custom'
              ? {
                  agents: team.map((m) => ({
                    role: m.role,
                    mode: m.mode,
                    ...(m.model !== '' ? { model: m.model } : {}),
                  })),
                }
              : { mode }),
          });
        }}
      >
        <h2 className="sec-title">{t('agents.run')}</h2>
        <label className="field">
          {t('agents.task')}
          <textarea required rows={3} dir="auto" value={task} autoFocus onChange={(e) => setTask(e.target.value)} />
        </label>
        <div className="form">
          <label className="field grow-field">
            {t('agents.team')}
            <select value={preset} onChange={(e) => setPreset(e.target.value as AgentPreset)}>
              {TEAMS.map(([id, label]) => (
                <option key={id} value={id}>
                  {t(label)}
                </option>
              ))}
            </select>
          </label>
          {(preset === 'tries' || preset === 'custom') && (
            <label className="field">
              {t('agents.count')}
              <input
                type="number"
                min={1}
                max={5}
                value={count}
                onChange={(e) => setCount(Math.min(5, Math.max(1, Number(e.target.value) || 1)))}
              />
            </label>
          )}
          {(preset === 'tries' || preset === 'plan-code-review') && (
            <label className="field">
              {t('setup.approvals')}
              {modes(mode, setMode, t('setup.approvals'))}
            </label>
          )}
        </div>
        {preset === 'custom' &&
          team.map((m, i) => (
            <div key={i} className="form" role="group" aria-label={`${t('agents.role')} ${i + 1}`}>
              <input
                className="grow-field"
                dir="auto"
                aria-label={t('agents.role')}
                placeholder={t('agents.role')}
                value={m.role}
                onChange={(e) => change(i, { role: e.target.value })}
              />
              <select
                aria-label={t('setup.model')}
                value={m.model}
                onChange={(e) => change(i, { model: e.target.value })}
              >
                {m.model === '' && <option value="">{t('setup.model')}</option>}
                {[...new Set([...(m.model !== '' ? [m.model] : []), ...models])].map((x) => (
                  <option key={x}>{x}</option>
                ))}
              </select>
              {modes(m.mode, (value) => change(i, { mode: value }), t('setup.approvals'))}
            </div>
          ))}
        <div className="form">
          <button className="btn primary">{t('agents.start')}</button>
          <button type="button" className="btn" onClick={onClose}>
            {t('store.cancel')}
          </button>
        </div>
      </form>
    </dialog>
  );
}

/** The changes of an agent, before they go into the project. */
export function MergeCard({
  changes,
  busy,
  diff,
  onYes,
  onNo,
}: {
  changes: readonly FileChange[];
  busy: boolean;
  diff: (change: FileChange) => React.ReactNode;
  onYes: () => void;
  onNo: () => void;
}) {
  const t = useT();
  const question = t('agents.mergeAsk', { count: changes.length });
  return (
    <div className="chat-ask merge" role="group" aria-label={question}>
      <strong>{question}</strong>
      <div className="merge-files">
        {changes.map((c) => (
          <details key={c.path} className="chat-change" open={changes.length < 4}>
            <summary>
              <span className="mono">{c.path}</span> <span className="ok">+{c.added}</span>{' '}
              <span className="err">-{c.removed}</span>
            </summary>
            {diff(c)}
          </details>
        ))}
      </div>
      <div className="form">
        <button className="btn primary" disabled={busy} onClick={onYes}>
          {t('agents.merge')}
        </button>
        <button className="btn" disabled={busy} onClick={onNo}>
          {t('store.cancel')}
        </button>
      </div>
    </div>
  );
}

/** Skills and plugins that may help. A click opens the safety card; nothing is added here. */
export function Offers({ offers, onLook }: { offers: readonly Offer[]; onLook: (input: string) => void }) {
  const t = useT();
  return (
    <section className="offers" aria-label={t('find.title')}>
      <h3 className="sec-title">{t('find.title')}</h3>
      {offers.map((o) => (
        <div key={o.input} className="offer">
          <div>
            <b dir="auto">{o.name}</b>{' '}
            <span className="faint small">
              {o.from === 'store' ? t('store.title') : 'GitHub'}
              {o.stars !== undefined && ` · ${t('find.stars', { count: o.stars })}`}
              {o.license !== undefined && ` · ${o.license}`}
            </span>
            <p dir="auto">{o.description}</p>
          </div>
          <button className="btn" aria-label={`${t('find.look')}: ${o.name}`} onClick={() => onLook(o.input)}>
            {t('find.look')}
          </button>
        </div>
      ))}
    </section>
  );
}
