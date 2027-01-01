/** Text files as Windows writes them: Notepad and PowerShell 5 also make UTF-16, and put a mark at the start. */

/** UTF-16 files start with this mark. All others are read as UTF-8. */
export const encodingOf = (data: Uint8Array): 'utf16le' | 'utf8' =>
  data[0] === 0xff && data[1] === 0xfe ? 'utf16le' : 'utf8';

export const textOf = (data: Buffer): string => data.toString(encodingOf(data));

/** `JSON.parse` of a file that may start with the mark. */
export const parseJson = (text: string): unknown => JSON.parse(text.replace(/^\uFEFF/, ''));
