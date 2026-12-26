import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * An input method (Vietnamese, Japanese, ...) uses this key itself. The Mac app (WebKit) ends the word first and
 * then sends the Enter without `isComposing`: only the old key code 229 still says so.
 */
export const composing = (e: { readonly keyCode: number; readonly nativeEvent: { readonly isComposing: boolean } }) =>
  e.nativeEvent.isComposing || e.keyCode === 229;
