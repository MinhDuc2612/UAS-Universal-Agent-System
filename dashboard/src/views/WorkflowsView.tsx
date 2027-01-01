import { DetailSheet } from '@/components/shell/DetailSheet';
import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { AgentDefinition, ChatWorkflow, Workflow, WorkflowStageInput } from '../api/types';
import { unsent } from '../components/Composer';
import { lockedProps } from '../components/gate';
import type { ConnectionState } from '../hooks/useConnection';
import { errText, usePoll } from '../hooks/usePoll';
import { useT } from '../i18n';
import { StateBadge } from './MonitorView';

/** A stage being edited: fan-out tasks are one per line. */
type Draft = { kind: 'fanOut'; tasks: string } | { kind: 'gate'; name: string };

const LIVE_MS = 2000;

/** Draft stages → API stages; an empty fan-out or gate name is dropped. */
export function toStages(drafts: readonly Draft[]): WorkflowStageInput[] {
  return drafts.flatMap<WorkflowStageInput>((d) => {
    if (d.kind === 'gate') return d.name.trim() === '' ? [] : [{ kind: 'gate', name: d.name.trim() }];
    const tasks = d.tasks
      .split('\n')
      .map((t) => t.trim())
      .filter((t) => t !== '');
    return tasks.length === 0 ? [] : [{ kind: 'fanOut', tasks }];
  });
}

/** A new chat with `/command ` in its box: the user adds words, or just sends it. */
async function openInChat(command: string): Promise<string> {
  const { chat } = await api.chatCreate({});
  unsent.set(chat.id, { text: `/${command} `, files: [] });
  return chat.id;
}

/**
 * Workflows view (CC-007). Build a pipeline of fan-out stages (tasks run in
 * parallel) and gates (pause for approval), start it, and watch it live. The
 * side panel shows the selected run's stages and results, with Approve /
 * Reject for a waiting gate and Stop. Instead of starting it here, the user can
 * keep it as a chat command. Actions lock while disconnected.
 */
export function WorkflowsView({
  connection,
  onGo,
  onChat,
}: {
  connection: ConnectionState;
  onGo: () => void;
  /** Open this chat. Without it (no chats for this user), a workflow runs only here. */
  onChat?: ((id: string) => void) | undefined;
}) {
  const [workflows, setWorkflows] = useState<readonly Workflow[] | null>(null);
  const [agents, setAgents] = useState<readonly AgentDefinition[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [agent, setAgent] = useState('');
  const [autoModel, setAutoModel] = useState(false);
  const [drafts, setDrafts] = useState<Draft[]>([{ kind: 'fanOut', tasks: '' }]);
  const [editing, setEditing] = useState(false);
  const [inChat, setInChat] = useState<readonly ChatWorkflow[]>([]);
  const chats = onChat !== undefined;
  const t = useT();
  const locked = lockedProps(connection, t);

  const refresh = (): void => {
    api
      .workflows()
      .then((w) => setWorkflows(w.workflows))
      .catch((e: unknown) => {
        if (workflows === null) setError(errText(e)); // later, the top of the page says it
      });
  };
  const live = workflows === null || workflows.some((w) => w.status === 'running' || w.status === 'waiting');
  usePoll(refresh, LIVE_MS, live);

  useEffect(() => {
    api
      .agents()
      .then((a) => setAgents(a.agents))
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!chats) return;
    api
      .chatWorkflows()
      .then((w) => setInChat(w.workflows ?? []))
      .catch(() => {});
  }, [chats]);

  const stages = toStages(drafts);
  const current = workflows?.find((w) => w.id === selected);

  async function act(fn: () => Promise<unknown>): Promise<void> {
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    }
    refresh();
  }

  async function start(): Promise<void> {
    await act(async () => {
      const { workflow } = await api.startWorkflow({
        name: name.trim(),
        stages,
        ...(agent !== '' ? { agent } : {}),
        ...(autoModel ? { autoModel } : {}),
      });
      setSelected(workflow.id);
      clear();
    });
  }

  function clear(): void {
    setName('');
    setDrafts([{ kind: 'fanOut', tasks: '' }]);
    setAutoModel(false);
    setEditing(false);
  }

  /** Keep it as a chat command and open a chat with it. */
  async function keep(): Promise<void> {
    await act(async () => {
      const spec = { name: name.trim(), stages, ...(agent !== '' ? { agent } : {}) };
      const { workflow } = await api.chatWorkflowAdd(spec);
      setInChat((all) => [...all, workflow]);
      clear();
      onChat?.(await openInChat(workflow.command));
    });
  }

  const setDraft = (i: number, d: Draft): void => setDrafts(drafts.map((x, j) => (j === i ? d : x)));

  return (
    <>
      <section className="sec" aria-label={t('workflowsView.listTitle')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('workflowsView.listTitle')}</h2>
          <div className="sec-tools">
            {workflows !== null && <span className="count">{workflows.length}</span>}
            <button className="link-btn acc" aria-expanded={editing} onClick={() => setEditing(!editing)}>
              + {t('workflowsView.newTitle')}
            </button>
          </div>
        </div>

        {editing && (
          <div className="editor" role="group" aria-label={t('workflowsView.newTitle')}>
            <div className="form">
              <div className="field grow-field">
                <label htmlFor="wf-name">{t('workflowsView.name')}</label>
                <input
                  id="wf-name"
                  className="mono"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="plan-review-build"
                />
              </div>
              <div className="field">
                <label htmlFor="wf-agent">{t('workflowsView.agent')}</label>
                <select id="wf-agent" value={agent} onChange={(e) => setAgent(e.target.value)}>
                  <option value="">{t('workflowsView.defaultAgent')}</option>
                  {agents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <label className="check-row">
              <input type="checkbox" checked={autoModel} onChange={(e) => setAutoModel(e.target.checked)} />
              <span>
                {t('workflowsView.autoModel')} <span className="faint small">{t('workflowsView.autoModelHint')}</span>
              </span>
            </label>
            <div className="stages">
              {drafts.map((d, i) => (
                <div className="field" key={i}>
                  <div className="stage-head">
                    <label htmlFor={`wf-stage-${i}`}>
                      {d.kind === 'fanOut'
                        ? t('workflowsView.stageTasks', { n: i + 1 })
                        : t('workflowsView.stageGate', { n: i + 1 })}
                    </label>
                    {drafts.length > 1 && (
                      <button className="link-btn" onClick={() => setDrafts(drafts.filter((_, j) => j !== i))}>
                        {t('workflowsView.removeStage', { n: i + 1 })}
                      </button>
                    )}
                  </div>
                  {d.kind === 'fanOut' ? (
                    <textarea
                      id={`wf-stage-${i}`}
                      rows={3}
                      value={d.tasks}
                      onChange={(e) => setDraft(i, { kind: 'fanOut', tasks: e.target.value })}
                    />
                  ) : (
                    <input
                      id={`wf-stage-${i}`}
                      className="mono"
                      value={d.name}
                      onChange={(e) => setDraft(i, { kind: 'gate', name: e.target.value })}
                    />
                  )}
                </div>
              ))}
            </div>
            <div className="actions">
              <button className="link-btn acc" onClick={() => setDrafts([...drafts, { kind: 'fanOut', tasks: '' }])}>
                {t('workflowsView.addTasks')}
              </button>
              <button className="link-btn acc" onClick={() => setDrafts([...drafts, { kind: 'gate', name: 'review' }])}>
                {t('workflowsView.addGate')}
              </button>
              <button className="link-btn push" onClick={() => setEditing(false)}>
                {t('agentsView.cancel')}
              </button>
              <button
                className="btn primary"
                onClick={() => void start()}
                {...locked}
                disabled={locked.disabled || name.trim() === '' || stages.length === 0}
              >
                {t('workflowsView.start')}
              </button>
              {chats && (
                <button
                  className="btn"
                  onClick={() => void keep()}
                  aria-describedby="wf-chat-hint"
                  {...locked}
                  disabled={locked.disabled || name.trim() === '' || stages.length === 0}
                >
                  {t('workflowsView.useInChat')}
                </button>
              )}
            </div>
            {chats && (
              <p id="wf-chat-hint" className="faint small">
                {t('workflowsView.inChatHint')}
              </p>
            )}
          </div>
        )}

        {error !== null && <p className="line error">{error}</p>}
        {workflows === null ? (
          error === null && <p className="line empty">{t('workflowsView.loading')}</p>
        ) : workflows.length === 0 ? (
          <p className="line empty">
            {t('workflowsView.none')}{' '}
            <button className="link-btn acc" onClick={onGo}>
              {t('chat.cmd.add')}
            </button>
          </p>
        ) : (
          <div className="grid-table">
            <div className="grow wf-row grow-head" aria-hidden="true">
              <span>{t('workflowsView.colStatus')}</span>
              <span>{t('workflowsView.colName')}</span>
              <span>{t('workflowsView.colStages')}</span>
              <span>{t('workflowsView.colStarted')}</span>
            </div>
            {workflows.map((w) => (
              <button
                key={w.id}
                className="grow wf-row"
                aria-current={selected === w.id ? 'true' : undefined}
                onClick={() => setSelected(w.id)}
              >
                <StateBadge state={w.status} />
                <span className="mono ellipsis">{w.name}</span>
                <span className="mono dim">{w.stages.length}</span>
                <span className="mono dim">
                  <bdi>{new Date(w.createdAt).toLocaleTimeString()}</bdi>
                </span>
              </button>
            ))}
          </div>
        )}
      </section>

      {inChat.length > 0 && (
        <section className="sec" aria-label={t('workflowsView.inChat')}>
          <div className="sec-head">
            <h2 className="sec-title">{t('workflowsView.inChat')}</h2>
          </div>
          <ul>
            {inChat.map((w) => (
              <li key={w.command} className="actions">
                <span className="mono ellipsis" dir="ltr" title={w.name}>
                  /{w.command}
                </span>
                <button
                  className="link-btn acc push"
                  aria-label={`${t('agents.open')} /${w.command}`}
                  {...locked}
                  onClick={() => void act(async () => onChat?.(await openInChat(w.command)))}
                >
                  {t('agents.open')}
                </button>
                <button
                  className="link-btn"
                  aria-label={`${t('store.remove')} /${w.command}`}
                  {...locked}
                  onClick={() =>
                    void act(async () => {
                      await api.chatWorkflowRemove(w.command);
                      setInChat((all) => all.filter((x) => x.command !== w.command));
                    })
                  }
                >
                  {t('store.remove')}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <DetailSheet
        className="panel"
        title={t('workflowsView.detail')}
        open={selected !== null}
        onClose={() => setSelected(null)}
      >
        <h2>{t('workflowsView.panelTitle')}</h2>
        {selected !== null && (
          <button className="panel-close" aria-label={t('panel.close')} onClick={() => setSelected(null)}>
            ×
          </button>
        )}
        {current === undefined ? (
          <p className="empty">{t('workflowsView.select')}</p>
        ) : (
          <div>
            <p className="meta">
              <StateBadge state={current.status} />
              <strong className="mono">{current.name}</strong>
            </p>
            {current.interrupted === true && <p className="dim small">{t('workflowsView.interrupted')}</p>}
            {current.error !== undefined && <p className="err small">{current.error}</p>}
            <ol className="timeline">
              {current.stages.map((s) => (
                <li key={s.id}>
                  <strong>{s.kind === 'fanOut' ? t('workflowsView.kindTasks') : t('workflowsView.kindGate')}</strong>{' '}
                  {s.label} <StateBadge state={s.state} />
                  {s.results?.map((r, i) => (
                    <div key={i} className="msg">
                      <div className="role">{r.task}</div>
                      {r.model !== undefined && (
                        <div className="mono faint small" dir="ltr">
                          {t('workflowsView.ranOn', { model: r.model })}
                        </div>
                      )}
                      <div className={r.ok ? 'body' : 'body risk'}>
                        {r.ok ? r.output : (r.error ?? t('workflowsView.failed'))}
                      </div>
                    </div>
                  ))}
                </li>
              ))}
            </ol>
            {current.gate !== undefined && (
              <div className="gate" role="group" aria-label={t('workflowsView.gateDecision')}>
                <div>{t('workflowsView.gateWaiting', { name: current.gate.name })}</div>
                <pre className="out">{current.gate.proposal}</pre>
                <div className="gate-actions">
                  <button
                    className="btn primary"
                    {...locked}
                    onClick={() => void act(() => api.decideGate(current.id, 'approve'))}
                  >
                    {t('workflowsView.approve')}
                  </button>
                  <button
                    className="btn"
                    {...locked}
                    onClick={() => void act(() => api.decideGate(current.id, 'reject'))}
                  >
                    {t('workflowsView.reject')}
                  </button>
                </div>
              </div>
            )}
            {(current.status === 'running' || current.status === 'waiting') && (
              <div className="gate-actions">
                <button className="btn" {...locked} onClick={() => void act(() => api.stopWorkflow(current.id))}>
                  {t('workflowsView.stop')}
                </button>
              </div>
            )}
          </div>
        )}
      </DetailSheet>
    </>
  );
}
