/** A small fake ComfyUI for tests: no model, no Python, almost no memory. */
import { chmodSync, copyFileSync, linkSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);
/**
 * Speaks the part of ComfyUI's API that UAS uses, and writes what it got to `seen.jsonl`. Files in its folder
 * change what it does: `broken` ends it at the start, `slow` never finishes a picture.
 */
const windows = process.platform === 'win32';
const PROGRAM = `
let last = {};
const { createServer } = require('node:http'), fs = require('node:fs'), path = require('node:path');
const arg = (n) => process.argv[process.argv.indexOf(n) + 1];
const note = (o) => fs.appendFileSync('seen.jsonl', JSON.stringify(o) + '\\n');
note({ pid: process.pid, argv: process.argv.slice(${windows ? 2 : 3}), env: Object.keys(process.env) });
if (fs.existsSync('broken')) { console.error('No module named torch'); process.exit(1); }
createServer((req, res) => {
  const json = (v, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
  if (req.url === '/system_stats') return json({});
  if (req.url === '/prompt') {
    let b = '';
    req.on('data', (d) => (b += d));
    return req.on('end', () => {
      const { prompt, prompt_id } = JSON.parse(b), file = prompt.source?.inputs.image;
      last = prompt;
      note({ prompt, source: file && fs.readFileSync(path.join(arg('--input-directory'), file)).toString('base64') });
      json({ prompt_id });
    });
  }
  const id = /^\\/history\\/(.+)$/.exec(req.url)?.[1];
  if (id && fs.existsSync('slow')) return json({});
  const images = [{ filename: 'uas_1.png', subfolder: '' }];
  const save = last.save?.class_type === 'SaveAudioMP3' ? { audio: [{ filename: 'uas_1.mp3', subfolder: '' }] } : { images };
  if (id) return json({ [id]: { status: { status_str: 'success' }, outputs: { save } } });
  if (req.url.includes('uas_1.mp3')) { res.writeHead(200); return res.end('ID3song'); }
  if (req.url.startsWith('/view?')) { res.writeHead(200); return res.end(fs.readFileSync('picture.png')); }
  json({}, 404);
}).listen(Number(arg('--port')), '127.0.0.1');
`;

/** Put it in `<dir>/ComfyUI`, with empty model files in `<dir>/AI-Models/comfyui`. Returns its folder. */
export function fakeComfy(dir: string, picture: Buffer = PNG): string {
  const folder = join(dir, 'ComfyUI');
  const python = join(folder, windows ? '.venv/Scripts/python.exe' : '.venv/bin/python');
  mkdirSync(dirname(python), { recursive: true });
  writeFileSync(join(folder, 'main.py'), windows ? PROGRAM : '');
  writeFileSync(join(folder, 'picture.png'), picture);
  if (windows) {
    // Windows starts only real programs: Node.js plays Python, and `main.py` is the script.
    try {
      linkSync(process.execPath, python);
    } catch {
      copyFileSync(process.execPath, python); // another disk
    }
  } else {
    writeFileSync(python, `#!${process.execPath}${PROGRAM}`);
    chmodSync(python, 0o755);
  }
  for (const file of [
    'diffusion_models/Qwen-Image-2.1-Turbo-Q8_0.gguf',
    'text_encoders/Qwen-Image-2.1-Turbo-Uncensored-AD-Q5_K.gguf',
    'vae/vae/qwen_image_2.1_vae_bf16.safetensors',
    'unet/qwen-image-edit-2511-Q4_K_M.gguf',
    'Lora/Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors',
    'text_encoders/split_files/text_encoders/qwen_2.5_vl_7b_fp8_scaled.safetensors',
    'vae/split_files/vae/qwen_image_vae.safetensors',
    'checkpoints/ace_step_1.5_turbo_aio.safetensors',
  ]) {
    const path = join(dir, 'AI-Models/comfyui', file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
  }
  return folder;
}

/** A WAV file of 0.1 seconds without sound: a browser can play it. */
export const WAV = Buffer.concat([
  Buffer.from('524946464413000057415645666d74201000000001000100c05d000080bb00000200100064617461c0120000', 'hex'),
  Buffer.alloc(4800),
]);
/** A fake Python with mlx-audio, and an empty voice model, in `dir`. It notes its job in `spoken.jsonl`. */
export function fakeVoice(dir: string): void {
  const env = join(dir, 'voice-env');
  mkdirSync(join(env, 'lib/python3.12/site-packages/mlx_audio'), { recursive: true });
  mkdirSync(join(env, 'bin'));
  mkdirSync(join(dir, 'AI-Models/OmniVoice-x'), { recursive: true });
  writeFileSync(join(dir, 'AI-Models/OmniVoice-x/config.json'), '{}');
  const program = `#!${process.execPath}
const fs = require('node:fs'), job = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.appendFileSync(${JSON.stringify(join(dir, 'spoken.jsonl'))}, JSON.stringify({ ...job, pid: process.pid, env: Object.keys(process.env) }) + '\\n');
if (job.text === 'break') { console.error('no Metal device'); process.exit(1); }
console.log('0 2');
if (job.text === 'slow') setInterval(() => {}, 1000);
else fs.writeFileSync(job.out, Buffer.from('${WAV.toString('base64')}', 'base64'));
`;
  writeFileSync(join(env, 'bin/python'), program);
  chmodSync(join(env, 'bin/python'), 0o755);
}
