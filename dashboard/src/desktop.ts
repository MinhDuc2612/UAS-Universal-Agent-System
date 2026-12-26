import type { NotchSettings } from './api/types';

/** The desktop app marks its windows. In a browser there is nobody to tell. */
export const inDesktop = (): boolean => sessionStorage.getItem('uas.desktop') === '1';

let last = Promise.resolve();
/**
 * Ask the desktop app for something. It is a visit to `/__desktop/<what>` that the app sees and stops,
 * so the page needs no extra rights (`desktop/src/main.rs`). One at a time: a new visit replaces an old one.
 */
export function tellDesktop(what: string, values: Readonly<Record<string, string | number>> = {}): void {
  if (!inDesktop()) return;
  const query = new URLSearchParams(Object.entries(values).map(([k, v]) => [k, String(v)]));
  last = last.then(() => {
    window.location.assign(`/__desktop/${what}?${query.toString()}`);
    return new Promise((done) => setTimeout(done, 60));
  });
}

export function tellNotch(notch: NotchSettings): void {
  tellDesktop('settings', {
    enabled: notch.enabled ? 1 : 0,
    screen: notch.screen,
    hotkey: notch.show.includes('quickAsk') ? notch.hotkey : '',
  });
}
