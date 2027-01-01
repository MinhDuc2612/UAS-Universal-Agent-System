import { spawn } from 'node:child_process';
import { once } from 'node:events';

/** Windows: another program has the file open. As Word does it: others may read the file, not write or delete it. */
export async function holdOpen(file: string): Promise<() => Promise<void>> {
  const hold = "$f = [IO.File]::Open($env:HELD, 'Open', 'ReadWrite', 'Read'); 'open'; Start-Sleep 60";
  const other = spawn('powershell.exe', ['-NoProfile', '-Command', hold], {
    env: { ...process.env, HELD: file },
    windowsHide: true,
  });
  await once(other.stdout, 'data');
  return async () => {
    const ended = once(other, 'exit');
    other.kill();
    await ended;
  };
}
