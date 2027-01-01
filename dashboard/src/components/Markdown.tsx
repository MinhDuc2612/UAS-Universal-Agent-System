import { useState, type ReactNode } from 'react';
import { copyText } from '../copy';
import { useT } from '../i18n';

/** `**bold**`, `` `code` ``, *italic* and links. Only https links are links. */
function inline(text: string): ReactNode[] {
  return text
    .split(/(`[^`]+`|\*\*[^*]+\*\*|\*[^*\s][^*]*\*|\[[^\]]+\]\(https:\/\/[^)\s]+\))/g)
    .filter((p) => p !== '')
    .map((p, i) => {
      if (/^`[^`]+`$/.test(p)) return <code key={i}>{p.slice(1, -1)}</code>;
      if (/^\*\*[^*]+\*\*$/.test(p)) return <strong key={i}>{p.slice(2, -2)}</strong>;
      if (/^\*[^*\s][^*]*\*$/.test(p)) return <em key={i}>{p.slice(1, -1)}</em>;
      const link = /^\[([^\]]+)\]\((https:\/\/[^)\s]+)\)$/.exec(p);
      if (link === null) return p;
      return (
        <a key={i} href={link[2]} title={link[2]} target="_blank" rel="noreferrer noopener">
          {link[1]}
        </a>
      );
    });
}

function Code({ text, lang }: { text: string; lang: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  return (
    <div className="md-code">
      <div>
        <span>{lang}</span>
        <button
          className="link-btn"
          onClick={() =>
            void copyText(text).then(
              () => setCopied(true),
              () => undefined
            )
          }
          aria-label={t('chat.copy')}
        >
          {copied ? '✓' : t('chat.copy')}
        </button>
      </div>
      <pre dir="ltr" tabIndex={0}>
        {text}
      </pre>
    </div>
  );
}

const cells = (row: string): string[] =>
  row
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim());

/** The Markdown that models write. It builds elements, never HTML, so an answer cannot run anything. */
export function Markdown({ text }: { text: string }) {
  const lines = text.replace(/\r/g, '').split('\n');
  const out: ReactNode[] = [];
  const take = (match: (line: string) => boolean, from: number): string[] => {
    const got: string[] = [];
    for (let j = from; j < lines.length && match(lines[j]!); j++) got.push(lines[j]!);
    return got;
  };
  for (let i = 0; i < lines.length;) {
    const line = lines[i]!;
    const fence = /^\s*```(.*)$/.exec(line);
    if (fence !== null) {
      const body = take((l) => !/^\s*```\s*$/.test(l), i + 1);
      out.push(<Code key={i} text={body.join('\n')} lang={fence[1]!.trim()} />);
      i += body.length + 2;
      continue;
    }
    if (line.trim() === '') {
      i++;
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading !== null) {
      // The page has its own h1 and h2.
      const Tag = heading[1]!.length === 1 ? 'h3' : heading[1]!.length === 2 ? 'h4' : 'h5';
      out.push(<Tag key={i}>{inline(heading[2]!)}</Tag>);
      i++;
      continue;
    }
    if (line.includes('|') && /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(lines[i + 1] ?? '')) {
      const rows = take((l) => l.includes('|'), i + 2);
      out.push(
        <div key={i} className="md-table" tabIndex={0}>
          <table>
            <thead>
              <tr>
                {cells(line).map((c, k) => (
                  <th key={k}>{inline(c)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, n) => (
                <tr key={n}>
                  {cells(r).map((c, k) => (
                    <td key={k}>{inline(c)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      i += rows.length + 2;
      continue;
    }
    const item = /^(\s*)(?:[-*]|\d+[.)])\s+/;
    if (item.test(line)) {
      const rows = take((l) => item.test(l) || /^\s{2,}\S/.test(l), i);
      const List = /^\s*\d/.test(line) ? 'ol' : 'ul';
      out.push(
        <List key={i}>
          {rows.map((r, k) => {
            const body = r.replace(item, '');
            const task = /^\[([ xX])\]\s+/.exec(body);
            const deep = Math.min(4, Math.floor(/^\s*/.exec(r)![0].length / 2));
            return (
              <li key={k} style={deep > 0 ? { marginInlineStart: deep * 18 } : undefined}>
                {task !== null && <span>{task[1] === ' ' ? '☐ ' : '☑ '}</span>}
                {inline(task !== null ? body.slice(task[0].length) : body)}
              </li>
            );
          })}
        </List>
      );
      i += rows.length;
      continue;
    }
    if (line.startsWith('>')) {
      const rows = take((l) => l.startsWith('>'), i);
      out.push(<blockquote key={i}>{inline(rows.map((r) => r.replace(/^>\s?/, '')).join(' '))}</blockquote>);
      i += rows.length;
      continue;
    }
    const rows = take((l) => l.trim() !== '' && !/^(?:\s*```|#{1,6}\s|>)/.test(l) && !item.test(l), i);
    out.push(
      <p key={i} dir="auto">
        {rows.flatMap((r, k) => (k === 0 ? inline(r) : [<br key={`b${k}`} />, ...inline(r)]))}
      </p>
    );
    i += Math.max(1, rows.length);
  }
  return <div className="md">{out}</div>;
}
