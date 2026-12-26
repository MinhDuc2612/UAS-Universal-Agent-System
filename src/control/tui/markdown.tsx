/** Text of an answer in the terminal: headings, lists, bold, code. One color for code. */
import { Box } from 'ink';
import type { ReactNode } from 'react';
import { theme } from './theme.js';
import { Text } from './ui.js';

/** An answer or a file must not control the terminal. */
export const clean = (s: string): string =>
  s
    .replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|.)/g, '')
    .replace(/\t/g, '  ')
    .replace(/[\p{Cc}‪-‮⁦-⁩]/gu, (c) => (c === '\n' ? c : ''));

function inline(line: string): ReactNode[] {
  return line.split(/(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)\s]+\))/g).map((part, i) => {
    if (/^`[^`]+`$/.test(part))
      return (
        <Text key={i} {...theme.code}>
          {part.slice(1, -1)}
        </Text>
      );
    if (/^\*\*[^*]+\*\*$/.test(part))
      return (
        <Text key={i} bold>
          {part.slice(2, -2)}
        </Text>
      );
    const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(part);
    // Show the real address: the words of a link can say anything.
    return link !== null ? `${link[1]} (${link[2]})` : part;
  });
}

export function Markdown({ text }: { text: string }) {
  let code = false;
  return (
    <Box flexDirection="column">
      {clean(text)
        .trimEnd()
        .split('\n')
        .map((line, i) => {
          if (/^\s*```/.test(line)) {
            code = !code;
            return (
              <Text key={i} {...theme.muted}>
                {code ? `┌ ${line.replace(/^\s*```/, '')}` : '└'}
              </Text>
            );
          }
          if (code)
            return (
              <Text key={i} {...theme.code}>
                │ {line}
              </Text>
            );
          const heading = /^#{1,6}\s+(.*)$/.exec(line);
          if (heading !== null)
            return (
              <Text key={i} bold underline>
                {heading[1]}
              </Text>
            );
          return <Text key={i}>{line === '' ? ' ' : inline(line.replace(/^(\s*)[-*]\s+/, '$1• '))}</Text>;
        })}
    </Box>
  );
}

export function Diff({ diff, max }: { diff: string; max: number }) {
  const lines = clean(diff).split('\n');
  return (
    <Box flexDirection="column">
      {lines.slice(0, max).map((l, i) => (
        <Text key={i} {...(l.startsWith('+') ? theme.ok : l.startsWith('-') ? theme.err : theme.muted)}>
          {'  '}
          {l}
        </Text>
      ))}
      {lines.length > max && <Text {...theme.muted}>{`  … +${lines.length - max}`}</Text>}
    </Box>
  );
}
