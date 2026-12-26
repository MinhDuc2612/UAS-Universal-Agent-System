/** The landing page keeps its promises (docs/design.md): plain words, real proof, nothing that is only for show. */
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const html = readFileSync('site/index.html', 'utf8');
const css = readFileSync('site/styles.css', 'utf8');
const text = html.replace(/<!--[\s\S]*?-->|<script[\s\S]*?<\/script>|<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('landing page', () => {
  it('has no hype words and no emoji', () => {
    expect(text).not.toMatch(/empower|unleash|revolution|supercharge|seamless|effortless|cutting.edge|game.chang/i);
    expect(text).not.toMatch(/\p{Extended_Pictographic}/u);
  });

  it('uses only the light palette and the recording shadow', () => {
    expect(css).not.toMatch(
      /gradient\(|backdrop-filter|blur\(|box-shadow:(?!\s*var\(--shadow-float\);)|@keyframes|animation:/
    );
    const dashboard = readFileSync('dashboard/src/styles.css', 'utf8');
    const light = dashboard.match(/:root\s*\{([^}]+)\}/)![1]!;
    expect(css.match(/:root\s*\{([^}]+)\}/)![1]).toEqual(light);
    const colors = (source: string) => [...new Set(source.match(/#[0-9a-f]{6}/gi))].sort();
    expect(colors(css)).toEqual(colors(light));
  });

  it('every file and every place it links to is there', () => {
    const own = [...html.matchAll(/(?:src|srcset|href|poster)="(?!https?:|#)([^"]+)"/g)].map((m) => m[1]!);
    expect(own.filter((f) => !existsSync(`site/${f}`))).toEqual([]);
    const anchors = [...html.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]!);
    expect(anchors.filter((a) => !html.includes(`id="${a}"`))).toEqual([]);
    const docs = [...html.matchAll(/blob\/main\/([^"]+)"/g)].map((m) => m[1]!);
    expect(docs.filter((f) => !existsSync(f))).toEqual([]);
  });

  it('the notes stay in time with the recorded clip', () => {
    type Clip = { marks: Record<string, number> };
    const { wide, phone } = JSON.parse(readFileSync('site/media/job.json', 'utf8')) as { wide: Clip; phone: Clip };
    const times = (name: string) => [...html.matchAll(new RegExp(`${name}="([^"]+)"`, 'g'))].map((m) => Number(m[1]));
    expect(times('data-at')).toEqual(Object.values(wide.marks));
    expect(times('data-phone')).toEqual(Object.values(phone.marks));
  });
});
