import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { HardwareInfo, NotchMetric } from '../api/types';
import { errText, usePoll } from '../hooks/usePoll';
import { useT, type MessageKey } from '../i18n';

const num = (bytes: number): string => (bytes / 2 ** 30).toFixed(1);
const gb = (bytes: number): string => `${num(bytes)} GB`;
const pct = (share: number): string => `${Math.round(share * 100)}%`;
const speed = (b: number): string => (b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB/s` : `${Math.round(b / 1e3)} KB/s`);
/** From this share on, the bar is `--warn` (v3: "high"). */
export const HIGH = 0.8;

/** One cell; no `share` = nothing real to measure, so no bar. `short` is the text on the notch bar. */
export interface Resource {
  id: NotchMetric;
  k: string;
  v: string;
  share?: number;
  short: string;
  sub: string;
}

/** The three groups of the card, in order. */
const GROUPS: readonly (readonly [MessageKey, readonly NotchMetric[]])[] = [
  ['resourcesCard.compute', ['cpu', 'gpu']],
  ['resourcesCard.memory', ['ram', 'disk']],
  ['resourcesCard.heatNet', ['temp', 'net']],
];

/** The cells from what the server detected: CPU, each GPU, RAM, disk, heat, network. Never guessed. */
export function resources(hw: HardwareInfo, t: ReturnType<typeof useT>): Resource[] {
  const { memory, cpu, gpus, loadedModels, storage, network, thermal } = hw;
  const used = memory.totalBytes - memory.freeBytes;
  // A model bigger than its VRAM runs partly from RAM (discrete memory only).
  const spill =
    memory.kind === 'discrete'
      ? (loadedModels ?? []).reduce((sum, m) => sum + Math.max(0, m.sizeBytes - m.vramBytes), 0)
      : 0;
  const load = Math.min(1, cpu.load1 / cpu.cores);
  const out: Resource[] = [
    {
      id: 'cpu',
      k: t('resourcesCard.cpu'),
      v: `${cpu.load1.toFixed(1)} / ${cpu.cores}`,
      share: load,
      short: pct(load),
      sub: `${cpu.model} · ${t('resourcesCard.cores', { count: cpu.cores })}`,
    },
  ];
  const gpu = { id: 'gpu' as const, k: t('resourcesCard.gpu') };
  if (gpus.length === 0) out.push({ ...gpu, v: '—', short: '—', sub: t('resourcesCard.noGpu') });
  for (const g of gpus) {
    const busy = g.utilizationPct !== undefined ? t('resourcesCard.busy', { pct: g.utilizationPct }) : undefined;
    if (g.vendor === 'apple') {
      const sub = `${g.name} · ${t('resourcesCard.sharesUnified')}`;
      out.push(
        g.utilizationPct === undefined
          ? { ...gpu, v: '—', short: '—', sub }
          : { ...gpu, v: busy!, share: g.utilizationPct / 100, short: `${g.utilizationPct}%`, sub }
      );
    } else if (g.totalBytes !== undefined && g.usedBytes !== undefined) {
      const share = g.usedBytes / g.totalBytes;
      const sub = ['VRAM', g.name, ...(busy ? [busy] : [])].join(' · ');
      out.push({ ...gpu, v: `${num(g.usedBytes)} / ${gb(g.totalBytes)}`, share, short: pct(share), sub });
    } else {
      const sub = [g.name, t('resourcesCard.vramNotDetected'), ...(busy ? [busy] : [])].join(' · ');
      out.push({ ...gpu, v: '—', short: busy ? `${g.utilizationPct}%` : '—', sub });
    }
  }
  out.push({
    id: 'ram',
    k: t('resourcesCard.ram'),
    v: `${num(used)} / ${gb(memory.totalBytes)}`,
    share: used / memory.totalBytes,
    short: pct(used / memory.totalBytes),
    sub:
      memory.kind === 'unified'
        ? `${t('resourcesCard.unified')} · ${t('resourcesCard.gpuMayUse')} ${
            memory.gpuLimitBytes !== undefined ? gb(memory.gpuLimitBytes) : t('resourcesCard.macosDefault')
          }`
        : [
            t('resourcesCard.free', { size: gb(memory.freeBytes) }),
            ...(spill > 0 ? [t('resourcesCard.runsFromRam', { size: gb(spill) })] : []),
          ].join(' · '),
  });
  if (storage !== undefined) {
    const share = 1 - storage.freeBytes / storage.totalBytes;
    out.push({
      id: 'disk',
      k: t('resourcesCard.disk'),
      v: `${num(storage.totalBytes - storage.freeBytes)} / ${gb(storage.totalBytes)}`,
      share,
      short: pct(share),
      sub: t('resourcesCard.free', { size: gb(storage.freeBytes) }),
    });
  }
  // The hottest sensor leads; on a Mac only the heat state is there without admin rights.
  const temps = [
    ...(cpu.temperatureC !== undefined ? [[t('resourcesCard.cpu'), cpu.temperatureC] as const] : []),
    ...gpus.flatMap((g) => (g.temperatureC !== undefined ? [[t('resourcesCard.gpu'), g.temperatureC] as const] : [])),
  ];
  const heat = { id: 'temp' as const, k: t('resourcesCard.heat') };
  if (temps.length > 0) {
    const hottest = Math.max(...temps.map(([, c]) => c));
    out.push({
      ...heat,
      v: `${hottest.toFixed(0)} °C`,
      share: Math.min(1, hottest / 100),
      short: `${hottest.toFixed(0)}°C`,
      sub: temps.map(([k, c]) => `${k} ${c.toFixed(0)} °C`).join(' · '),
    });
  } else if (thermal !== undefined) {
    const v = t(thermal === 'hot' ? 'resourcesCard.heatHot' : 'resourcesCard.heatNormal');
    out.push({ ...heat, v, short: v, sub: t('resourcesCard.heatMac') });
  } else out.push({ ...heat, v: '—', short: '—', sub: t('resourcesCard.heatNone') });
  const net = network !== undefined ? `↓ ${speed(network.rxBytesPerSec)} ↑ ${speed(network.txBytesPerSec)}` : undefined;
  out.push({
    id: 'net',
    k: t('resourcesCard.net'),
    v: net ?? t('resourcesCard.measuring'),
    short: net ?? '—',
    sub: t('resourcesCard.netSub'),
  });
  return out;
}

/**
 * Resources (memory.md log #41; v3 layout CC-021), in three groups: compute
 * (CPU, GPU), memory (RAM, disk), heat and network. One request, polled, so
 * every number is live; a bar where there is a share to show.
 */
export function ResourcesCard({ live = true }: { live?: boolean }) {
  const [hw, setHw] = useState<HardwareInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const t = useT();

  useEffect(() => {
    if (!live) return;
    let alive = true;
    api
      .hardware()
      .then((h) => {
        if (alive) {
          setHw(h);
          setError(null);
        }
      })
      .catch((e: unknown) => {
        if (alive) setError(errText(e));
      });
    return () => {
      alive = false;
    };
  }, [live]);

  usePoll(
    () => {
      api
        .hardware()
        .then((h) => setHw(h))
        .catch(() => {});
    },
    3000,
    live
  );

  const cells = hw === null ? [] : resources(hw, t);
  return (
    <section className="sec res">
      <h2 className="res-label">{t('resourcesCard.title')}</h2>
      {error !== null ? (
        <p className="res-note error">{t('resourcesCard.failed', { error })}</p>
      ) : hw === null ? (
        <p className="res-note">{t('resourcesCard.loading')}</p>
      ) : (
        GROUPS.map(([head, ids]) => (
          <div key={head} className="res-group" role="group" aria-label={t(head)}>
            <h3 className="res-head">{t(head)}</h3>
            {cells
              .filter((r) => ids.includes(r.id))
              .map((r, i) => (
                <div key={r.id + i} className="res-cell">
                  <span className="ink2">{r.k}</span>
                  <div className={r.share !== undefined && r.share >= HIGH ? 'bar high' : 'bar'} aria-hidden="true">
                    {r.share !== undefined && <div style={{ width: pct(r.share) }} />}
                  </div>
                  <span className={r.share !== undefined ? 'v' : 'v wide'}>
                    <bdi dir="ltr">{r.v}</bdi>
                  </span>
                  {r.share !== undefined && (
                    <span className="pct">
                      <bdi dir="ltr">{pct(r.share)}</bdi>
                    </span>
                  )}
                  <span className="sub" title={r.sub} dir="auto">
                    {r.sub}
                  </span>
                </div>
              ))}
          </div>
        ))
      )}
    </section>
  );
}
