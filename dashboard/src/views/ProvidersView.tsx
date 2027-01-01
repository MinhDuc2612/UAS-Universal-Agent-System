import { useState } from 'react';
import { api } from '../api/client';
import type { OllamaPullStatus, ProviderRow, SettingsInfo, SubscriptionStatus } from '../api/types';
import { ProviderLogo } from '../components/ProviderLogo';
import { errText, usePoll } from '../hooks/usePoll';
import { copyText } from '../copy';
import { useT } from '../i18n';

function credential(row: ProviderRow, t: ReturnType<typeof useT>): string {
  if (row.credential === 'cloud-cli') return t('providersView.cloudCli');
  if (row.credential === 'shell') return t('providersView.credentialShell');
  if (row.credential === 'envFile') return t('providersView.credentialEnvFile');
  if (row.credential === 'keychain') return t('providersView.credentialKeychain');
  if (row.credential === 'login') return t('providersView.signedIn');
  if (row.credential === 'not-needed') return t('providersView.noKeyNeeded');
  return t('providersView.noKey');
}

/** Company names are brands: the same in every language. */
/** Rows next to each other with the same company, in server order. */
function groupsOf(rows: readonly ProviderRow[]): [string, ProviderRow[]][] {
  const groups: [string, ProviderRow[]][] = [];
  for (const row of rows) {
    const last = groups.at(-1);
    if (last !== undefined && last[0] === row.group) last[1].push(row);
    else groups.push([row.group, [row]]);
  }
  return groups;
}

const GROUP_NAMES: Readonly<Record<string, string>> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google',
  github: 'GitHub',
  openrouter: 'OpenRouter',
  huggingface: 'Hugging Face',
  xai: 'xAI',
  moonshot: 'Moonshot AI (Kimi)',
  mistral: 'Mistral',
  deepseek: 'DeepSeek',
  minimax: 'MiniMax',
  zai: 'Z.ai',
  alibaba: 'Alibaba Cloud',
  ollama: 'Ollama',
};

/** Settings › Providers: explicit switches, keys, local downloads and official plan sign-in. */
function CloudForm({ row, refresh, disabled }: { row: ProviderRow; refresh: () => void; disabled: boolean }) {
  const t = useT();
  const [result, setResult] = useState('');
  const [busy, setBusy] = useState(false);
  const fields =
    row.id === 'azure'
      ? ['endpoint', 'models', 'api', 'scope']
      : row.id === 'bedrock'
        ? ['region', 'profile', 'models', 'baseUrl']
        : ['project', 'location', 'models'];
  const command = row.signIn!.command;
  async function act(action: () => Promise<string>) {
    setBusy(true);
    setResult('');
    try {
      setResult(await action());
    } catch (e) {
      setResult(errText(e));
    } finally {
      setBusy(false);
    }
  }
  // Cloud accounts are for people who know these words: one level down.
  return (
    <details className="cloud-form">
      <summary>{t('setup.more')}</summary>
      <form
        className="provider-key-form"
        onSubmit={(e) => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          const updates = Object.fromEntries(
            fields.map((field) => {
              const value = String(data.get(field) ?? '').trim();
              return [field, field === 'models' && value ? value.split(',').map((m) => m.trim()) : value];
            })
          );
          void act(async () => {
            await api.setCloud(row.id, updates);
            refresh();
            return t('general.saved');
          });
        }}
      >
        {fields.map((field) => (
          <label key={field}>
            <code>{field}</code> <input name={field} dir="ltr" defaultValue={String(row.settings?.[field] ?? '')} />
          </label>
        ))}
        <button className="row-btn" disabled={disabled || busy}>
          {t('general.save')}
        </button>
        <code dir="ltr">{command}</code>
        <button
          type="button"
          className="link-btn"
          disabled={busy}
          onClick={() =>
            void act(async () => {
              await copyText(command);
              return t('providersView.copied');
            })
          }
        >
          {t('providersView.copy')}
        </button>
        <button
          type="button"
          className="link-btn"
          disabled={disabled || busy}
          onClick={() =>
            void act(async () => {
              const response = await api.checkCloud(row.id);
              return response.ok ? t('providersView.signedIn') : response.message;
            })
          }
        >
          {t('providersView.checkCloud')}
        </button>
        <span role="status">{result}</span>
      </form>
    </details>
  );
}

export function ProvidersView({ disabled = false }: { disabled?: boolean }) {
  const [info, setInfo] = useState<SettingsInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState('');
  const [keyFor, setKeyFor] = useState('');
  const [key, setKey] = useState('');
  const [keyResult, setKeyResult] = useState('');
  const [auth, setAuth] = useState<Readonly<Record<string, SubscriptionStatus>>>({});
  /** Folds the user opened or closed; a fold they never touched is open when a provider in it is on. */
  const [opened, setOpened] = useState<Readonly<Record<string, boolean>>>({});
  const [model, setModel] = useState('qwen3:8b');
  const [pull, setPull] = useState<OllamaPullStatus | null>(null);
  const t = useT();

  const refresh = (): void => {
    api
      .settings()
      .then(setInfo)
      .catch((e: unknown) => {
        if (info === null) setError(errText(e)); // later, the top of the page says it
      });
  };
  usePoll(refresh, 30_000);
  const pendingAuth = Object.values(auth).some((s) => s.state === 'pending');
  usePoll(
    () => {
      for (const [id, status] of Object.entries(auth)) {
        if (status.state !== 'pending') continue;
        api
          .planSignInStatus(id)
          .then((next) => {
            setAuth((old) => ({ ...old, [id]: next }));
            if (next.state === 'signed-in') refresh();
          })
          .catch((e: unknown) => setAuth((old) => ({ ...old, [id]: { state: 'error', error: errText(e) } })));
      }
    },
    1000,
    pendingAuth
  );
  usePoll(
    () => {
      if (model === '') return;
      api
        .ollamaPullStatus(model)
        .then(setPull)
        .catch(() => {});
    },
    1000,
    pull?.state === 'downloading'
  );

  async function toggle(row: ProviderRow): Promise<void> {
    setBusy(row.id);
    setError(null);
    try {
      await api.setProviderEnabled(row.id, !row.enabled);
      refresh();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy('');
    }
  }

  async function saveKey(row: ProviderRow): Promise<void> {
    setBusy(row.id);
    setKeyResult('');
    try {
      const result = await api.setProviderKey(row.id, key);
      setKeyResult(
        result.shell !== undefined
          ? t('providersView.shellWins', { name: result.shell })
          : result.saved
            ? t('general.saved')
            : result.works
              ? t('providersView.keyWorks')
              : t('providersView.keyFailed', { error: result.error ?? '' })
      );
      setKey('');
      refresh();
    } catch (e) {
      setKeyResult(errText(e));
    } finally {
      setBusy('');
    }
  }

  async function signIn(row: ProviderRow): Promise<void> {
    setBusy(row.id);
    try {
      const status = await api.startPlanSignIn(row.id);
      setAuth((old) => ({ ...old, [row.id]: status }));
    } catch (e) {
      setAuth((old) => ({ ...old, [row.id]: { state: 'error', error: errText(e) } }));
    } finally {
      setBusy('');
    }
  }

  async function signOut(row: ProviderRow): Promise<void> {
    setBusy(row.id);
    try {
      const next = await api.signOutPlan(row.id);
      setAuth((old) => ({ ...old, [row.id]: next }));
      refresh();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy('');
    }
  }

  async function download(): Promise<void> {
    if (model.trim() === '') return;
    setBusy('pull');
    setError(null);
    try {
      setPull(await api.startOllamaPull(model.trim()));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy('');
    }
  }

  const percent =
    pull?.total !== undefined && pull.total > 0
      ? Math.min(100, Math.round((pull.received / pull.total) * 100))
      : undefined;
  return (
    <div className="status">
      <section className="sec" aria-label={t('providersView.downloadTitle')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('providersView.downloadTitle')}</h2>
        </div>
        <div className="form">
          <div className="field grow-field">
            <label htmlFor="ollama-model">{t('providersView.modelId')}</label>
            <input
              id="ollama-model"
              dir="ltr"
              value={model}
              onChange={(e) => {
                setModel(e.target.value);
                setPull(null);
              }}
            />
          </div>
          <button
            className="btn primary"
            disabled={disabled || busy === 'pull' || pull?.state === 'downloading'}
            onClick={() => void download()}
          >
            {pull?.state === 'downloading' ? t('providersView.downloading') : t('providersView.download')}
          </button>
        </div>
        {pull !== null && (
          <p className={pull.state === 'error' ? 'line error' : 'line small'}>
            {pull.state === 'done'
              ? t('providersView.downloadDone', { model })
              : pull.state === 'error'
                ? pull.error
                : t('providersView.pullProgress', { percent: percent === undefined ? '…' : `${percent}%` })}
          </p>
        )}
      </section>

      <section className="sec" aria-label={t('providersView.title')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('providersView.title')}</h2>
        </div>
        {error !== null && <p className="line error">{error}</p>}
        {info === null && error === null && <p className="line empty">{t('providersView.loading')}</p>}
        {info !== null &&
          groupsOf(info.providers).map(([group, rows]) => {
            const on = rows.filter((r) => r.enabled).length;
            return (
              <details
                key={group}
                className="provider-fold"
                open={opened[group] ?? on > 0}
                onToggle={(e) => {
                  const isOpen = e.currentTarget.open;
                  setOpened((old) => ({ ...old, [group]: isOpen }));
                }}
              >
                <summary>
                  <h3 className="provider-group">{GROUP_NAMES[group] ?? t('providersView.groupCustom')}</h3>
                  {on > 0 && <span className="count">{` · ${t('providersView.on')}: ${on}`}</span>}
                </summary>
                {rows.map((row) => {
                  const status = auth[row.id];
                  const signsIn =
                    !row.external &&
                    (row.way === 'plan' || row.way === 'key-sign-in') &&
                    !row.locked &&
                    row.signInLocked === undefined;

                  return (
                    <div key={row.id} className="provider-setting">
                      <ProviderLogo id={row.id} name={row.name} />
                      <div className="provider-setting-main">
                        <b>{row.name}</b>
                        <span className={row.credential === 'login' ? 'chip ok' : 'dim small'}>
                          {credential(row, t)}
                        </span>
                        {row.note !== undefined && <span className="faint small">{row.note}</span>}
                        {row.signInLocked !== undefined && (
                          <span className="faint small">{`${t('providersView.signInLocked')}: ${row.signInLocked}`}</span>
                        )}
                      </div>
                      <span className="chip">{t(row.enabled ? 'providersView.on' : 'providersView.off')}</span>
                      <div className="provider-actions">
                        {row.kind !== 'plan' &&
                          row.keyEnv !== undefined &&
                          (row.kind === 'cloud' || row.credential !== 'keychain') && (
                            <>
                              <button
                                className="link-btn"
                                onClick={() => {
                                  setKeyFor(keyFor === row.id ? '' : row.id);
                                  setKeyResult('');
                                  setKey(''); // a key typed for one company must never go to another
                                }}
                              >
                                {t('providersView.setKey')}
                              </button>
                              {(row.credential === 'shell' || row.credential === 'envFile') && (
                                <button
                                  className="link-btn"
                                  disabled={disabled}
                                  onClick={() =>
                                    void api
                                      .deleteProviderKey(row.id)
                                      .then(({ shell }) => {
                                        setError(
                                          shell === undefined ? null : t('providersView.shellWins', { name: shell })
                                        );
                                        refresh();
                                      })
                                      .catch((e: unknown) => setError(errText(e)))
                                  }
                                >
                                  {t('providersView.removeKey')}
                                </button>
                              )}
                            </>
                          )}
                        {signsIn && row.credential === 'none' && (
                          <button
                            className="link-btn acc"
                            disabled={disabled || busy === row.id || status?.state === 'pending'}
                            onClick={() => void signIn(row)}
                          >
                            {status?.state === 'pending' ? t('providersView.pending') : t('providersView.signIn')}
                          </button>
                        )}
                        {!row.external &&
                          row.kind !== 'cloud' &&
                          (row.credential === 'login' || row.credential === 'keychain') && (
                            <button
                              className="link-btn"
                              disabled={disabled || busy === row.id}
                              onClick={() => void signOut(row)}
                            >
                              {t('providersView.signOut')}
                            </button>
                          )}
                        <button
                          className="row-btn"
                          role="switch"
                          aria-checked={row.enabled}
                          aria-label={`${row.enabled ? t('providersView.turnOff') : t('providersView.turnOn')} ${row.name}`}
                          disabled={disabled || busy === row.id || row.locked}
                          onClick={() => void toggle(row)}
                        >
                          {t(row.enabled ? 'providersView.turnOff' : 'providersView.turnOn')}
                        </button>
                      </div>
                      {row.signIn && <CloudForm row={row} refresh={refresh} disabled={disabled} />}
                      {keyFor === row.id && (
                        <div className="provider-key-form">
                          <input
                            aria-label={t('providersView.keyFor', { name: row.name })}
                            type="password"
                            dir="ltr"
                            autoComplete="off"
                            value={key}
                            placeholder={row.keyEnv}
                            onChange={(e) => setKey(e.target.value)}
                          />
                          <button
                            className="btn"
                            disabled={disabled || key === '' || busy === row.id}
                            onClick={() => void saveKey(row)}
                          >
                            {t('providersView.saveKey')}
                          </button>
                        </div>
                      )}
                      {keyFor === row.id && keyResult !== '' && <p className="line small">{keyResult}</p>}
                      {status?.state === 'pending' && status.verificationUrl !== undefined && (
                        <p className="line small">
                          {status.userCode !== undefined && <strong className="mono">{status.userCode} · </strong>}
                          <a className="acc" href={status.verificationUrl} target="_blank" rel="noreferrer noopener">
                            {t('providersView.openSignIn')}
                          </a>
                        </p>
                      )}
                      {status?.state === 'signed-out' && status.note !== undefined && (
                        <p className="line small">{status.note}</p>
                      )}
                      {status?.state === 'error' && <p className="line error">{status.error}</p>}
                    </div>
                  );
                })}
              </details>
            );
          })}
      </section>
    </div>
  );
}
