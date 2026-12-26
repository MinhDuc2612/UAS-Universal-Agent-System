import { useEffect, useState } from 'react';
import { api, ApiError } from '../api/client';
import { errText } from '../hooks/usePoll';
import type { WorkItem } from '../api/types';
import { useT } from '../i18n';

/** Load once on mount; `null` while loading. */
function useLoad<T>(load: () => Promise<T>): { data: T | null; error: string | null; status: number } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState(0);
  useEffect(() => {
    let alive = true;
    load()
      .then((d) => {
        if (alive) setData(d);
      })
      .catch((e: unknown) => {
        if (!alive) return;
        setError(errText(e));
        if (e instanceof ApiError) setStatus(e.status);
      });
    return () => {
      alive = false;
    };
  }, [load]);
  return { data, error, status };
}

const loadWork = () => api.workItems();
const DONE = new Set(['done', 'closed', 'cancelled']);

/**
 * Work items (ECC control pane parity): the open items of `uas work`, as a
 * section under Resources. Shown only when an item is open (the v3 Status page
 * has no empty slot for it); hidden for a user who is not an admin.
 */
export function WorkItemsCard() {
  const { data, error, status } = useLoad(loadWork);
  const t = useT();
  if (status === 403) return null;
  const open: readonly WorkItem[] = (data?.workItems ?? []).filter((w) => !DONE.has(w.status));
  if (error === null && open.length === 0) return null;
  return (
    <section className="sec">
      <div className="sec-head">
        <h2 className="sec-title">
          {error === null ? t('workItemsCard.titleOpen', { count: open.length }) : t('workItemsCard.title')}
        </h2>
        <span className="mono faint">uas work list</span>
      </div>
      {error !== null ? (
        <p className="line empty error">{t('workItemsCard.failed', { error })}</p>
      ) : (
        open.map((w) => (
          <div key={w.id} className="line work-row">
            <span className="mono faint">{w.id}</span>
            <span className="mono dim">{w.status}</span>
            <span className="ellipsis">
              {w.url !== undefined ? <a href={w.url}>{w.title}</a> : w.title}
              {w.owner !== undefined ? ` (${w.owner})` : ''}
            </span>
          </div>
        ))
      )}
    </section>
  );
}
