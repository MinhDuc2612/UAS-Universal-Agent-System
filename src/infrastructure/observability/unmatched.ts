/**
 * UAS — Errors that have no plain message yet. UAS counts them, so
 * the most common ones get a real message next. Only the kind of an error is
 * kept: never its text, a path or a secret.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { renameSync } from '../files.js';

export interface UnmatchedError {
  readonly errorClass: string;
  readonly code: string;
  readonly step: string;
  readonly count: number;
  readonly lastSeen: string;
}

const MAX = 200;
let home: string | undefined;

/** Turn the counter on. Without this call (tests, scripts) nothing is written. */
export function countUnmatchedIn(dir: string): void {
  home = dir;
}

const fileIn = (dir: string): string => join(dir, 'logs', 'unmatched-errors.json');
/** A short name, never free text. */
const word = (value: unknown): string => (typeof value === 'string' && /^[\w.-]{1,40}$/.test(value) ? value : '');

export function unmatchedErrors(dir: string): UnmatchedError[] {
  try {
    const rows: unknown = JSON.parse(readFileSync(fileIn(dir), 'utf8'));
    return Array.isArray(rows) ? (rows as UnmatchedError[]).sort((a, b) => b.count - a.count) : [];
  } catch {
    return [];
  }
}

export function countUnmatched(error: { errorClass?: unknown; code?: unknown; step?: unknown }): void {
  if (home === undefined) return;
  const seen = { errorClass: word(error.errorClass) || 'Error', code: word(error.code), step: word(error.step) };
  try {
    const rows = unmatchedErrors(home);
    const at = rows.findIndex((r) => r.errorClass === seen.errorClass && r.code === seen.code && r.step === seen.step);
    const row = { ...seen, count: (rows[at]?.count ?? 0) + 1, lastSeen: new Date().toISOString() };
    if (at >= 0) rows[at] = row;
    else rows.push(row);
    const kept = rows.sort((a, b) => b.count - a.count).slice(0, MAX - 1);
    if (!kept.includes(row)) kept.push(row);
    const file = fileIn(home);
    mkdirSync(join(home, 'logs'), { recursive: true, mode: 0o700 });
    writeFileSync(`${file}.tmp`, `${JSON.stringify(kept, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  } catch {
    // Counting must never make a second problem.
  }
}
