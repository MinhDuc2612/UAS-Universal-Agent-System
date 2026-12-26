/** The parts of the full-screen terminal: they are the same in the chat and in the setup. */
import { Box, Text as InkText, useBoxMetrics, type DOMElement } from 'ink';
import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { surface, theme } from './theme.js';

/** The screen has its own background, so a text without a color would take the terminal's. */
export const Text = (props: ComponentProps<typeof InkText>) => <InkText {...theme.text} {...props} />;

/** The whole terminal. */
export function Screen({ width, height, children }: { width: number; height: number; children: ReactNode }) {
  return (
    <Box flexDirection="column" width={width} height={height} overflow="hidden" {...surface.screen}>
      {children}
    </Box>
  );
}

/** The logo, from `dashboard/src/assets/uas-logo.png`. */
export const WORDMARK_WIDTH = 36;
export function Wordmark() {
  return (
    <Box flexDirection="column" flexShrink={0} width={WORDMARK_WIDTH}>
      {[
        '▄▄▄▄      ▄▄▄▄▖ ▗▟▖    ▄▄▄▄▄▄▄▄▄▄▄▖ ',
        '████      ███▛ ▗███▄  ███████████▛  ',
        '████      ██▛ ▄█████▙ ▜██▌          ',
        '████      █▀ ▟██▛▀███▙ ▜██████████▄ ',
        '████      ▘ ▟██▛  ▝▜██▙▖▀▀▀▀▀▀▀████▙',
        '▜███▙▖    ▗▟██▛     ▀▀▀▘       ▐████',
        ' ▜███████████▛ ▗███████████████████▘',
        '  ▝▀▜███████▛ ▗█████████████████▛▀  ',
      ].map((row) => (
        <Text key={row}>{row}</Text>
      ))}
    </Box>
  );
}

/** A key and what it does. */
export function Key({ name, children }: { name: string; children: ReactNode }) {
  return (
    <Text wrap="truncate">
      {name}
      <Text {...theme.muted}> {children}</Text>
    </Text>
  );
}

type Fill = 'accent' | 'ok' | 'warn' | 'err';
/** A short word that must be seen. Without colors it is inverted. */
export function Chip({ fill, children }: { fill: Fill; children: ReactNode }) {
  const paint = surface[fill];
  return (
    <InkText bold {...paint} {...theme.onFill} inverse={paint.backgroundColor === undefined}>
      {' '}
      {children}{' '}
    </InkText>
  );
}

export interface ListRow {
  readonly label: string;
  readonly hint?: string | undefined;
}
/** The chosen row is filled over its whole width. */
export function List({ rows, index, max }: { rows: readonly ListRow[]; index: number; max: number }) {
  const top = Math.max(0, Math.min(index - max + 1, rows.length - max));
  return (
    <Box flexDirection="column">
      {rows.slice(top, top + max).map((r, i) => {
        const on = top + i === index;
        return (
          <Box key={top + i} paddingX={1} {...(on ? surface.accent : {})}>
            <InkText wrap="truncate" bold={on} {...(on ? theme.onFill : theme.text)}>
              {on ? '› ' : '  '}
              {r.label}
              {r.hint !== undefined && r.hint !== '' && (
                <InkText bold={false} {...(on ? theme.onFill : theme.muted)}>{`  ${r.hint}`}</InkText>
              )}
            </InkText>
          </Box>
        );
      })}
    </Box>
  );
}

/** `calm`: full is good, e.g. the steps of the setup. */
export function Meter({ pct, width, calm = false }: { pct: number; width: number; calm?: boolean }) {
  const full = Math.round((Math.min(100, Math.max(0, pct)) / 100) * width);
  return (
    <Text>
      <Text {...(pct >= 80 && !calm ? theme.warn : theme.accent)}>{'━'.repeat(full)}</Text>
      <Text {...theme.muted}>{'─'.repeat(width - full)}</Text>
    </Text>
  );
}

const FRAMES = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
/** It moves, so you see that UAS works, and for how long. */
export function Spinner({ children }: { children: ReactNode }) {
  const [from] = useState(() => Date.now());
  const [now, setNow] = useState(from);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 80);
    return () => clearInterval(timer);
  }, []);
  return (
    <Text wrap="truncate">
      <Text {...theme.live}>{FRAMES[Math.floor((now - from) / 80) % FRAMES.length]} </Text>
      <Text {...theme.muted}>
        {Math.floor((now - from) / 1000)}s {children}
      </Text>
    </Text>
  );
}

/** Shows the end of its content. `up`: how many rows the user went back. `onSize` gives the most it can go back, and how much came new. */
export function Scroll({
  up,
  onSize,
  children,
}: {
  up: number;
  onSize: (max: number, grown: number) => void;
  children: ReactNode;
}) {
  const view = useRef<DOMElement>(null);
  const inside = useRef<DOMElement>(null);
  const seen = useBoxMetrics(view as React.RefObject<DOMElement>).height;
  const whole = useBoxMetrics(inside as React.RefObject<DOMElement>).height;
  const max = Math.max(0, whole - seen);
  const before = useRef(max);
  useEffect(() => {
    onSize(max, max - before.current);
    before.current = max;
  }, [max, onSize]);
  return (
    <Box
      ref={view}
      flexDirection="column"
      flexGrow={1}
      flexBasis={0}
      overflow="hidden"
      contentOffsetY={max - Math.min(up, max)}
    >
      <Box ref={inside} flexDirection="column" flexShrink={0}>
        {children}
      </Box>
    </Box>
  );
}
