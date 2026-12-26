/**
 * UAS — Voice in the chat. It runs OmniVoice with mlx-audio (Apple's AI engine) from a Python folder of the user.
 * The text goes in and a WAV file comes out; nothing leaves this computer.
 */
import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const list = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};
export interface VoiceParts {
  readonly python: string;
  readonly model: string;
}
/** A Python with mlx-audio and the OmniVoice model, in the home folder or next to ComfyUI. */
export function findVoice(roots: readonly string[]): VoiceParts | undefined {
  // Only names of Python folders: a look into Desktop or Documents makes macOS ask the user.
  const python = roots
    .flatMap((root) => list(root).flatMap((name) => (/env|mlx/i.test(name) ? [join(root, name)] : [])))
    .find((dir) => list(join(dir, 'lib')).some((v) => existsSync(join(dir, 'lib', v, 'site-packages/mlx_audio'))));
  const model = roots
    .flatMap((root) => [join(root, 'AI-Models'), join(root, 'Models')])
    .flatMap((dir) => list(dir).flatMap((name) => (/^omnivoice/i.test(name) ? [join(dir, name)] : [])))
    .find((dir) => existsSync(join(dir, 'config.json')));
  return python === undefined || model === undefined ? undefined : { python: join(python, 'bin/python'), model };
}

/** A long text is read in parts. The first part is the sample that gives the others the same voice. */
const SPEAK = String.raw`
import json, re, sys, textwrap, wave
import numpy as np
import mlx.core as mx
from mlx_audio.tts.utils import load_model

job = json.load(sys.stdin)
# A Chinese, Japanese or Korean letter takes about as long as three others.
size = lambda s: sum(3 if ord(c) > 0x2E7F else 1 for c in s)
parts = [""]
for line in re.findall(r"[^.!?。！？…\n]+[.!?。！？…]*\s*", job["text"]):
    for piece in textwrap.wrap(line, 80 if size(line) > 2 * len(line) else 240) if size(line) > 240 else [line]:
        if parts[-1] and size(parts[-1] + piece) > (120 if len(parts) == 1 else 240):
            parts.append("")
        parts[-1] += piece + (" " if piece != line else "")
parts = [p.strip() for p in parts if re.search(r"\w", p)]
model = load_model(job["model"])
rate, sound, sample = model.sample_rate, [], {}
for i, part in enumerate(parts):
    print(i, len(parts), flush=True)
    mx.random.seed(job["seed"])
    made = np.concatenate([np.array(r.audio, dtype=np.float32).reshape(-1) for r in model.generate(text=part, **sample)])
    sample = sample or {"ref_audio": mx.array(made), "ref_text": part}
    sound += [made, np.zeros(rate // 4, dtype=np.float32)]
with wave.open(job["out"], "wb") as f:
    f.setnchannels(1)
    f.setsampwidth(2)
    f.setframerate(rate)
    f.writeframes((np.concatenate(sound).clip(-1, 1) * 32767).astype("<i2").tobytes())
`;

/** Read `text` out loud into the file `out`. Throws when the program fails; `log` then says why. */
export async function speak(
  { python, model }: VoiceParts,
  job: { readonly text: string; readonly seed: number; readonly out: string; readonly log: string },
  signal: AbortSignal,
  onStep: (step: number, steps: number) => void
): Promise<Buffer> {
  const log = openSync(job.log, 'w', 0o600);
  // No keys of UAS in its environment.
  const { PATH, HOME, TMPDIR, LANG } = process.env;
  const child = spawn(python, ['-I', '-c', SPEAK], {
    stdio: ['pipe', 'pipe', log],
    env: { PATH, HOME, TMPDIR, LANG, HF_HUB_OFFLINE: '1', PYTHONDONTWRITEBYTECODE: '1' },
    signal,
    killSignal: 'SIGKILL',
  });
  closeSync(log);
  child.stdout!.on('data', (data: Buffer) => {
    const at = /(?:^|\n)(\d+) (\d+)\n$/.exec(data.toString());
    if (at !== null) onStep(Number(at[1]), Number(at[2]));
  });
  child.stdin!.on('error', () => undefined); // it ended early: its exit code says so
  child.stdin!.end(JSON.stringify({ model, text: job.text, seed: job.seed, out: job.out }));
  const code = await new Promise<number | null>((done, fail) => child.once('error', fail).once('close', done));
  if (code !== 0) throw new Error(`the voice program ended with ${code}`);
  return readFileSync(job.out);
}
