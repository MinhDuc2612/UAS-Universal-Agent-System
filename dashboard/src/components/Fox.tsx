import { useEffect, useState, type ReactNode } from 'react';
import type { ChatView } from '../../../src/control/chat/contract';
import { useMood, type Mood } from '../../../src/control/chat/mood';
import { api } from '../api/client';

const CHANGED = 'uas-fox';
/** Turns the fox on or off, and tells the open chat. */
export async function saveFox(on: boolean): Promise<void> {
  await api.saveSettings({ fox: on });
  window.dispatchEvent(new CustomEvent(CHANGED, { detail: on }));
}
export function useFox(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    let active = true;
    // It is only a picture: without the setting, the chat goes on.
    const look = (): void =>
      void api.settings().then(
        (s) => active && setOn(s.fox === true),
        () => undefined
      );
    look();
    // `/fox` in the terminal changes the same setting.
    window.addEventListener('focus', look);
    const changed = (e: Event): void => setOn((e as CustomEvent<boolean>).detail);
    window.addEventListener(CHANGED, changed);
    return () => {
      active = false;
      window.removeEventListener('focus', look);
      window.removeEventListener(CHANGED, changed);
    };
  }, []);
  return on;
}

/** The fox of a chat. It has a state of its own, so a key press does not draw the whole chat again. */
export function ChatFox({ chat }: { chat: ChatView }) {
  const [touched, setTouched] = useState(0);
  useEffect(() => {
    const touch = (): void => setTouched((n) => n + 1);
    window.addEventListener('keydown', touch);
    window.addEventListener('pointerdown', touch);
    return () => {
      window.removeEventListener('keydown', touch);
      window.removeEventListener('pointerdown', touch);
    };
  }, []);
  return <Fox mood={useMood(chat, touched)} />;
}

const CUT = 'var(--background)';
const coat = 'var(--fox-coat)';
const mark = 'var(--fox-mark)';
const dark = 'var(--fox-dark)';
const eye = 'var(--fox-eye)';

/** A filled shape with round corners. */
const Part = ({ d, color, round = 6 }: { d: string; color: string; round?: number }) => (
  <path d={d} fill={color} stroke={color} strokeWidth={round} strokeLinejoin="round" strokeLinecap="round" />
);
const Line = ({ d, color, width = 5 }: { d: string; color: string; width?: number }) => (
  <path d={d} fill="none" stroke={color} strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" />
);
/** The same on the other side of the middle. */
const Both = ({ children }: { children: ReactNode }) => (
  <>
    {children}
    <g transform="scale(-1,1)">{children}</g>
  </>
);

const EYES: Readonly<Record<Mood, ReactNode>> = {
  ready: <ellipse cx="-21" cy="1" rx="4.6" ry="6.6" fill={eye} />,
  working: <ellipse cx="-20" cy="6" rx="4.6" ry="5" fill={eye} />,
  ask: (
    <>
      <circle cx="-21" cy="0" r="9" fill="var(--fox-amber)" />
      <circle cx="-20" cy="2" r="4" fill="var(--fox-pupil)" />
    </>
  ),
  done: <Line d="M-29 3 Q-21 -8 -13 3" color={eye} />,
  problem: (
    <>
      <Line d="M-30 -3 L-17 -9" color={eye} width={4} />
      <circle cx="-21" cy="5" r="4.6" fill={eye} />
    </>
  ),
  sleep: <Line d="M-29 1 Q-21 8 -13 1" color={eye} />,
};

function Head({ mood, at }: { mood: Mood; at: string }) {
  const down = mood === 'problem';
  return (
    <g transform={at}>
      <Both>
        <Part d={down ? 'M-46 -6 L-74 -20 L-22 -30 Z' : 'M-46 -4 L-50 -62 L-8 -28 Z'} color={coat} round={8} />
        <Part d={down ? 'M-46 -13 L-62 -18 L-34 -24 Z' : 'M-41 -20 L-42 -44 L-23 -28 Z'} color={dark} round={3} />
      </Both>
      <Part d="M-50 -4 L-14 -28 L14 -28 L50 -4 L54 12 L6 56 L-6 56 L-54 12 Z" color={coat} round={8} />
      <Both>
        <Part d="M-54 13 L-25 15 L-9 34 L-6 55 L-10 52 Z" color={mark} round={8} />
        {EYES[mood]}
      </Both>
      <Part d="M-7 50 L7 50 L0 58 Z" color={down ? 'var(--fox-red)' : dark} />
    </g>
  );
}

const TAIL = {
  side: [
    'M150 198 C212 200 232 158 206 112 C202 142 182 160 146 164 Z',
    'M206 112 C218 134 220 152 212 170 L190 152 C198 142 204 128 206 112 Z',
  ],
  up: [
    'M150 196 C204 190 226 140 200 78 C196 116 178 142 146 158 Z',
    'M200 78 C212 106 214 130 206 150 L183 132 C192 116 198 98 200 78 Z',
  ],
  flat: [
    'M150 198 L222 198 C228 184 212 172 190 174 C174 174 160 176 148 178 Z',
    'M200 198 L222 198 C228 184 212 172 190 174 Z',
  ],
} as const;
const HEAD_AT: Readonly<Record<Exclude<Mood, 'sleep'>, string>> = {
  ready: 'translate(111,70)',
  working: 'translate(111,76)',
  ask: 'translate(114,70) rotate(10)',
  done: 'translate(111,64) rotate(-6)',
  problem: 'translate(111,82)',
};

function Asleep() {
  return (
    <>
      <Part d="M42 196 C40 138 84 112 130 114 C186 116 214 152 208 196 Z" color={coat} round={8} />
      <Line d="M206 200 C190 170 150 164 120 176" color={CUT} width={28} />
      <Part
        d="M208 190 C196 168 160 164 116 182 C108 188 110 196 120 198 L200 198 C208 198 210 194 208 190 Z"
        color={coat}
        round={8}
      />
      <Part d="M116 182 C108 188 110 196 120 198 L146 198 L150 173 C138 174 126 178 116 182 Z" color={mark} round={8} />
      <Head mood="sleep" at="translate(72,152) rotate(-8) scale(.82)" />
    </>
  );
}

function Sitting({ mood }: { mood: Exclude<Mood, 'sleep'> }) {
  const [tail, tip] = TAIL[mood === 'done' ? 'up' : mood === 'problem' ? 'flat' : 'side'];
  return (
    <>
      <Part d={tail} color={coat} round={8} />
      <Part d={tip} color={mark} round={8} />
      <Line d="M156 206 L138 146" color={CUT} width={12} />
      <Part d="M94 96 C74 128 70 166 76 198 L152 198 C154 160 146 124 128 96 Z" color={coat} round={8} />
      <Part d="M91 100 L131 100 L111 150 Z" color={mark} />
      <Line d="M111 168 L111 200" color={CUT} />
      <Line d="M84 197 L104 197 M118 197 L138 197" color={dark} width={12} />
      {mood === 'ask' && (
        <>
          <Line d="M84 150 L50 118" color={CUT} width={28} />
          <Part d="M88 146 L96 160 L100 140 Z" color={coat} round={16} />
          <Line d="M90 148 L52 116" color={coat} width={20} />
          <Line d="M54 118 L51 115" color={dark} width={20} />
        </>
      )}
      <g transform={HEAD_AT[mood]}>
        <Line d="M-54 14 L-6 58 L6 58 L54 14" color={CUT} width={18} />
      </g>
      <Head mood={mood} at={HEAD_AT[mood]} />
      {mood === 'working' && (
        <>
          <Part d="M58 158 L164 158 L172 202 L50 202 Z" color={CUT} round={14} />
          <Part d="M62 160 L160 160 L167 200 L55 200 Z" color="var(--fox-laptop)" />
          <Line d="M111 170 L125 192 L97 192 Z" color={mark} />
          <Line d="M74 159 L88 159 M134 159 L148 159" color={dark} width={13} />
        </>
      )}
    </>
  );
}

/** The words next to it say the same, so screen readers skip it. */
export function Fox({ mood }: { mood: Mood }) {
  return (
    <svg key={mood} className="fox" data-mood={mood} viewBox="24 0 208 204" aria-hidden="true" focusable="false">
      {mood === 'sleep' ? <Asleep /> : <Sitting mood={mood} />}
    </svg>
  );
}
