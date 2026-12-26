/** Questions in the terminal: pick from a list, type a line, or paste a key that is never shown. They look like the chat. */
import { useRef, useState } from 'react';
import { Box, render, useInput, useWindowSize } from 'ink';
import { message } from '../messages/index.js';
import { surface, theme } from '../tui/theme.js';
import { List, Meter, Screen, Text, Wordmark, WORDMARK_WIDTH } from '../tui/ui.js';

export interface PromptLook {
  /** What the question is part of, e.g. "Set up UAS". */
  readonly title?: string;
  /** What the user must read before the answer. PgUp and PgDn move it. */
  readonly lines?: readonly string[];
  /** The row that is chosen first. */
  readonly index?: number;
  /** Stay under the text that is already in the terminal. */
  readonly inline?: boolean;
}
interface PromptProps extends PromptLook {
  label: string;
  choices?: readonly string[];
  secret?: boolean;
  answer: (value: string) => void;
}
/** Rows of a list on screen at once. Typing filters the list. */
const ROWS = 10;
const WIDTH = 80;
/** Ctrl+C: leave quietly. */
export class Cancelled extends Error {}

/** Whole lines: a command that will run must not be cut. */
const wrap = (lines: readonly string[], width: number): string[] =>
  lines.flatMap((l) => (l === '' ? [''] : (l.match(new RegExp(`.{1,${width}}`, 'gu')) ?? [])));

export function Prompt({
  label,
  choices: all,
  secret,
  answer,
  title,
  lines = [],
  index: first = 0,
  inline,
}: PromptProps) {
  const { columns, rows } = useWindowSize();
  const value = useRef('');
  const [visible, show] = useState('');
  const [index, select] = useState(first);
  const [top, setTop] = useState(0);
  const find = (text: string) => all?.filter((c) => c.toLowerCase().includes(text.toLowerCase()));
  const choices = find(visible);

  const logo = inline !== true && columns >= WIDTH + WORDMARK_WIDTH + 12;
  const width = Math.min(WIDTH, columns - 4);
  const step = /^(\d+)\/(\d+) +/.exec(label);
  const question = step === null ? label : label.slice(step[0].length);
  const max = Math.max(3, Math.min(ROWS, rows - 12));
  const text = wrap(lines, width - 4);
  const room = Math.max(3, rows - 11 - (choices === undefined ? 1 : Math.min(max, choices.length)));
  const last = Math.max(0, text.length - room);

  useInput((input, key) => {
    if (key.return) {
      const selected = all ? find(value.current)?.[index] : value.current.trim();
      if (selected) answer(selected);
      return;
    }
    if (key.pageUp || key.pageDown)
      return setTop((t) => Math.max(0, Math.min(last, t + (key.pageUp ? -1 : 1) * Math.max(1, room - 1))));
    if (key.upArrow || key.downArrow) {
      const n = choices?.length ?? 0;
      if (n) select((i) => (i + (key.upArrow ? -1 : 1) + n) % n);
      return;
    }
    if (key.backspace || key.delete) value.current = value.current.slice(0, -1);
    else if (!key.ctrl && !key.meta && /^[^\r\n]+$/.test(input)) value.current += input;
    select(0);
    show(secret && value.current ? '****' : value.current);
  });

  const body = (
    <Box flexDirection="column" width={width} flexShrink={0} rowGap={1}>
      {step !== null && (
        <Text>
          <Meter pct={(Number(step[1]) / Number(step[2])) * 100} width={20} calm />
          <Text {...theme.muted}>{`  ${step[1]}/${step[2]}`}</Text>
        </Text>
      )}
      {text.length > 0 && (
        <Box flexDirection="column" paddingX={2} {...surface.panel}>
          <Text>{text.slice(Math.min(top, last), Math.min(top, last) + room).join('\n')}</Text>
          {last > 0 && (
            <Text {...theme.accent}>
              PgUp PgDn {Math.min(text.length, Math.min(top, last) + room)}/{text.length}
            </Text>
          )}
        </Box>
      )}
      <Text bold>{question}</Text>
      {(choices === undefined || visible !== '') && (
        <Box paddingX={2} {...surface.raised}>
          <Text>
            {visible}
            <Text inverse> </Text>
          </Text>
        </Box>
      )}
      {choices !== undefined && <List rows={choices.map((c) => ({ label: c }))} index={index} max={max} />}
      <Text {...theme.muted}>
        {choices !== undefined && `${message('setup.choose')}. `}
        {message('setup.enter')}.{choices !== undefined && choices.length > max && `  ${index + 1}/${choices.length}`}
      </Text>
    </Box>
  );
  if (inline === true) return body;
  return (
    <Screen width={columns} height={rows}>
      <Box flexShrink={0} paddingX={2} {...surface.panel}>
        <Text bold>{title ?? 'UAS'}</Text>
      </Box>
      <Box flexGrow={1} alignItems="center" justifyContent="center" columnGap={6}>
        {logo && <Wordmark />}
        {body}
      </Box>
    </Screen>
  );
}

export async function ask(
  label: string,
  choices?: readonly string[],
  secret = false,
  look: PromptLook = {}
): Promise<string> {
  if (choices?.length === 0) throw new Error();
  let result = '';
  const root = render(
    <Prompt
      {...look}
      label={label}
      {...(choices ? { choices } : {})}
      secret={secret}
      answer={(s) => {
        result = s;
        root.unmount();
      }}
    />,
    { alternateScreen: look.inline !== true }
  );
  await root.waitUntilExit();
  if (!result) throw new Cancelled();
  return result;
}
