/** Copy a text. A phone opens UAS without HTTPS, and there the browser has no `navigator.clipboard`. */
export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard !== undefined) return navigator.clipboard.writeText(text);
  const box = document.createElement('textarea');
  box.value = text;
  box.readOnly = true; // no keyboard on the phone
  box.style.position = 'fixed';
  box.style.opacity = '0';
  const before = document.activeElement;
  document.body.append(box);
  box.focus();
  box.select();
  const done = document.execCommand('copy');
  box.remove();
  if (before instanceof HTMLElement) before.focus();
  if (!done) throw new Error('The browser did not copy the text.');
}
