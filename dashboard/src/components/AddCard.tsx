import { Dialog, DialogContent, DialogTitle } from './ui/dialog';
import type { ReactNode } from 'react';
import { Tip, isTerm } from './Tip';
import { useState } from 'react';
import type { AddPlan, InstalledItem, PlanPart } from '../../../src/ecosystem/store/contract';
import { useT } from '../i18n';

export interface AddChoice {
  only: string[];
  on: string[];
  values: Record<string, string>;
}
interface Props {
  messages?: ReactNode;
  dismissible?: boolean;
  plan: AddPlan;
  /** For an update: the item as it is now. */
  was?: InstalledItem | undefined;
  busy: boolean;
  onAdd: (choice: AddChoice) => void;
  onCancel: () => void;
}

/** More parts than this start folded: the card must stay short. */
const SHOWN = 8;

/**
 * The safety card: what it is, where it is from, what it can do, and what is
 * inside. It adds one pack: every part is on, with one switch for them all.
 * Turning one part off is a choice, under "Pick some".
 */
export function AddCard({ plan, was, busy, onAdd, onCancel, messages, dismissible = true }: Props) {
  const t = useT();
  const open = plan.parts.filter((p) => p.blocked === undefined);
  const [picking, setPicking] = useState(false);
  const [only, setOnly] = useState<ReadonlySet<string>>(new Set(open.map((p) => p.id)));
  const [on, setOn] = useState<ReadonlySet<string>>(
    new Set(
      open
        .filter((p) => p.site !== undefined || p.risky)
        // What the user turned off stays off in an update.
        .filter((p) => was?.parts.find((old) => old.id === p.id)?.on !== false)
        .map((p) => p.id)
    )
  );
  const [values, setValues] = useState<Record<string, string>>({});
  const flip = (set: ReadonlySet<string>, id: string): ReadonlySet<string> => {
    const next = new Set(set);
    if (!next.delete(id)) next.add(id);
    return next;
  };
  const needs = plan.needs.filter((n) => only.has(n.part) && on.has(n.part));
  const missing = needs.some((n) => (values[n.id] ?? '').trim() === '');
  const switches = open.filter((p) => only.has(p.id) && (p.site !== undefined || p.risky));
  const allOn = switches.every((p) => on.has(p.id));
  const label = (p: PlanPart): string => `${p.kind} · ${p.name}`;
  const parts = (
    <ul className="store-parts">
      {plan.parts.map((p) => (
        <li key={p.id}>
          {picking && p.blocked === undefined ? (
            <label>
              <input type="checkbox" checked={only.has(p.id)} onChange={() => setOnly(flip(only, p.id))} /> {label(p)}
            </label>
          ) : (
            <span dir="auto">{label(p)}</span>
          )}
          <span className="sub" dir="auto">
            {p.blocked !== undefined ? t('store.blocked', { reason: p.blocked }) : p.description}
          </span>
        </li>
      ))}
    </ul>
  );
  const u = plan.update;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && dismissible) onCancel();
      }}
    >
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        className="max-h-[90dvh] overflow-y-auto p-0 sm:max-w-[560px]"
      >
        <section className="sec store-card" aria-label={plan.name}>
          <div className="sec-head">
            <DialogTitle className="sec-title" dir="auto">
              {plan.name}
            </DialogTitle>
          </div>
          <div className="store-body">
            {messages}
            {plan.description !== '' && (
              <p className="lead" dir="auto">
                {plan.description}
              </p>
            )}
            <dl className="store-facts">
              <dt>{t('store.from')}</dt>
              <dd className="mono">
                {plan.link !== undefined ? (
                  <a href={plan.link} target="_blank" rel="noreferrer">
                    {plan.from}
                  </a>
                ) : (
                  <bdi>{plan.from}</bdi>
                )}
              </dd>
              <dt>{t('store.version')}</dt>
              <dd className="mono">{plan.version}</dd>
              <dt>{t('store.license')}</dt>
              <dd className={plan.licenseOk ? '' : 'warn'}>{plan.licenseOk ? plan.license : t('store.licenseNone')}</dd>
              <dt>
                {t('store.signature')} <Tip term="signature" />
              </dt>
              <dd className={plan.signature === 'untrusted' ? 'warn' : ''}>
                {t(
                  plan.signature === 'trusted'
                    ? 'store.signed'
                    : plan.signature === 'unsigned'
                      ? 'store.unsigned'
                      : 'store.untrusted'
                )}
              </dd>
              <dt>{t('store.can')}</dt>
              <dd>
                <ul>
                  <li>{t('store.canRead')}</li>
                  {plan.can.run && <li className="warn">{t('store.canRun')}</li>}
                  {plan.can.internet && <li>{t('store.canInternet')}</li>}
                  {plan.can.keys.length > 0 && <li>{t('store.canKeys', { keys: plan.can.keys.join(', ') })}</li>}
                </ul>
              </dd>
              <dt>{t('store.scan')}</dt>
              <dd className={plan.scan.ok ? 'ok' : 'warn'}>
                {t(plan.scan.ok ? 'store.scanOk' : 'store.scanBad')}
                {plan.scan.findings.length > 0 && (
                  <details>
                    <summary>{t('setup.details')}</summary>
                    {plan.scan.findings.map((f, i) => (
                      <p key={i} className="mono small" dir="ltr">
                        {f.file}:{f.line} {f.message}
                      </p>
                    ))}
                  </details>
                )}
              </dd>
              {u !== undefined && (
                <>
                  <dt>{t('store.update')}</dt>
                  <dd>
                    {t('store.changes', {
                      added: u.added.length,
                      changed: u.changed.length,
                      removed: u.removed.length,
                    })}
                    {u.newRisks.length > 0 && (
                      <p>
                        <strong className="warn">
                          {t('store.newRisk')}: {u.newRisks.join(', ')}
                        </strong>
                      </p>
                    )}
                  </dd>
                </>
              )}
            </dl>
            <p className="store-kinds">
              {[...new Set(plan.parts.map((p) => p.kind))].filter(isTerm).map((kind) => (
                <span key={kind}>
                  <bdi>{kind}</bdi> <Tip term={kind} />
                </span>
              ))}
            </p>
            {plan.parts.length > SHOWN && !picking ? (
              <details>
                <summary>
                  {t('store.inside')} ({plan.parts.length})
                </summary>
                {parts}
              </details>
            ) : (
              <>
                <h3 className="sec-title">{t('store.inside')}</h3>
                {parts}
              </>
            )}
            {!picking && switches.length > 0 && (
              <label className="store-switch">
                <input
                  type="checkbox"
                  checked={allOn}
                  onChange={() => setOn(new Set(allOn ? [] : switches.map((p) => p.id)))}
                />
                <span>
                  <strong>{t('store.allOn')}</strong>{' '}
                  <bdi>{switches.map((p) => p.site ?? p.runs ?? p.name).join(', ')}</bdi>
                  {!allOn && <span className="sub">{t('store.off')}</span>}
                </span>
              </label>
            )}
            {(picking ? switches : []).map((p) => (
              <label key={p.id} className="store-switch">
                <input type="checkbox" checked={on.has(p.id)} onChange={() => setOn(flip(on, p.id))} />
                <span>
                  <strong>{p.name}</strong>{' '}
                  {p.site !== undefined
                    ? t('store.site', { site: p.site })
                    : p.runs !== undefined
                      ? t('store.runs', { command: p.runs })
                      : t('store.canRun')}
                  {!on.has(p.id) && <span className="sub">{t('store.off')}</span>}
                </span>
              </label>
            ))}
            {needs.map((n) => (
              <label key={n.id} className="field">
                {t('store.value', { label: n.label })}
                <input
                  type={n.secret ? 'password' : 'text'}
                  autoComplete="off"
                  value={values[n.id] ?? ''}
                  onChange={(e) => setValues({ ...values, [n.id]: e.target.value })}
                />
              </label>
            ))}
            <div className="form">
              <button
                className="btn primary"
                disabled={busy || only.size === 0 || missing}
                onClick={() => onAdd({ only: [...only], on: [...on].filter((id) => only.has(id)), values })}
              >
                {t(u !== undefined ? 'store.update' : 'store.add')}
              </button>
              {open.length > 1 && !picking && (
                <button className="btn" disabled={busy} onClick={() => setPicking(true)}>
                  {t('store.pick')}
                </button>
              )}
              <button className="btn" disabled={busy} onClick={onCancel}>
                {t('store.cancel')}
              </button>
            </div>
          </div>
        </section>
      </DialogContent>
    </Dialog>
  );
}
