/**
 * UAS — Which models make pictures. No list of names decides, and the user does not have to know: UAS tries the model.
 * Two tries in a row without a picture: it cannot. When the user says that it can, it gets one last try.
 */
import { inlineImage } from '../../intelligence/providers/http.js';
import type { ChatResponse, ModelInfo, PictureShape } from '../../intelligence/providers/interface.js';
import { costOf } from '../../intelligence/providers/router.js';
import type { UasRuntime } from '../../runtime/factory.js';
import type { StorageBackend } from '../../runtime/storage/index.js';

/** What kind of picture a file is, from its first bytes. Undefined: it is no picture. */
export function pictureKind(file: Buffer): 'png' | 'jpeg' | 'webp' | 'gif' | undefined {
  const head = file.toString('latin1', 0, 12);
  if (head.startsWith('\x89PNG')) return 'png';
  if (head.startsWith('\xff\xd8\xff')) return 'jpeg';
  if (head.startsWith('GIF8')) return 'gif';
  return head.startsWith('RIFF') && head.endsWith('WEBP') ? 'webp' : undefined;
}

/** The media type and the file ending of something UAS made. */
export function mediaOf(file: Buffer): { readonly type: string; readonly end: string } {
  const head = file.toString('latin1', 0, 12);
  if (head.startsWith('RIFF') && head.endsWith('WAVE')) return { type: 'audio/wav', end: 'wav' };
  if (head.startsWith('ID3') || head.startsWith('\xff\xfb')) return { type: 'audio/mpeg', end: 'mp3' };
  const kind = pictureKind(file) ?? 'png';
  return { type: `image/${kind}`, end: kind.replace('jpeg', 'jpg') };
}

/** Tries in a row before UAS says that a model cannot do it. */
const TRIES = 2;
interface Known {
  /** It made a new picture, or could not. */
  readonly make?: boolean;
  readonly change?: boolean;
  /** True: it does nothing else, so each message is a picture. False: it also answered a normal message. */
  readonly only?: boolean;
}
type Says = ModelInfo['pictures'];

export class PictureModels {
  constructor(private readonly storage: StorageBackend) {}

  private known(model: string): Known {
    return this.storage.get<Known>(`picture-models/${model}`) ?? {};
  }
  note(model: string, found: Known): void {
    this.storage.set(`picture-models/${model}`, { ...this.known(model), ...found });
  }
  /** False: do not ask this model. Undefined: only a try can tell. What it did before says more than its provider. */
  can(model: string, says: Says, change = false): boolean | undefined {
    const known = this.known(model);
    if (!change) return known.make ?? (says === undefined ? undefined : says !== 'no');
    return known.change ?? (known.make === false || says === 'no' ? false : undefined);
  }
  chats(model: string, says: Says): boolean {
    return (this.known(model).only ?? (says === 'yes' ? false : undefined)) === false;
  }
  only(model: string, says: Says): boolean {
    const known = this.known(model);
    return known.make !== false && (known.only ?? says === 'only');
  }

  /** Try the model for real, and remember what it did. `last`: the user says that it can, so one more try. */
  async ask(runtime: UasRuntime, job: PictureJob, spend: (usd: number) => void, last = false): Promise<PictureAnswer> {
    const kind = job.source === undefined ? 'make' : 'change';
    const did = this.known(job.model)[kind] === true;
    for (let left = last ? 1 : TRIES; ; left--) {
      const answer = await askForPicture(runtime, job);
      spend(answer.costUsd);
      if (answer.data !== undefined) this.note(job.model, { [kind]: true });
      if (answer.data !== undefined || answer.refused) return answer;
      // It made pictures before and now it says why not: that is a refusal too.
      if (did && !/^(no\W*)?$/i.test(answer.words)) return { ...answer, refused: true };
      if (left > 1) continue;
      this.note(job.model, { [kind]: false });
      return answer;
    }
  }
}

/** What a model did with a picture request. */
export interface PictureAnswer {
  readonly data?: Buffer;
  /** Its words, when there is no picture. */
  readonly words: string;
  readonly refused: boolean;
  readonly costUsd: number;
}

/** The pictures of an answer, as files. */
export function fileOf(url: string): Buffer | undefined {
  const data = Buffer.from(inlineImage(url)?.data ?? '', 'base64');
  return pictureKind(data) === undefined ? undefined : data;
}

interface PictureJob {
  readonly model: string;
  readonly prompt: string;
  readonly shape: PictureShape;
  readonly source?: Buffer | undefined;
  readonly efforts?: readonly string[] | undefined;
  readonly signal: AbortSignal;
}
/** Ask a model for one picture. It throws only for trouble: a wrong key, no credit, no network. */
async function askForPicture(runtime: UasRuntime, job: PictureJob): Promise<PictureAnswer> {
  const { model, prompt, shape, source, signal } = job;
  const quick = job.efforts?.find((e) => e === 'off' || e === 'none');
  const mimeType = `image/${source === undefined ? 'png' : (pictureKind(source) ?? 'png')}`;
  const response: ChatResponse = await runtime.infer({
    model,
    picture: shape,
    signal,
    // A model that only writes says its short "NO" faster without thinking.
    ...(quick !== undefined ? { effort: quick } : {}),
    messages: [
      {
        role: 'system',
        content: [
          {
            type: 'text',
            text: `Answer with one ${shape} picture of what the user says${source === undefined ? '' : ', made from the picture of the user'}. If you cannot make pictures, answer only: NO`,
          },
        ],
      },
      {
        role: 'user',
        content: [
          ...(source === undefined
            ? []
            : [{ type: 'image' as const, url: `data:${mimeType};base64,${source.toString('base64')}`, mimeType }]),
          { type: 'text', text: prompt },
        ],
      },
    ],
  });
  signal.throwIfAborted();
  const data = response.content.flatMap((b) => (b.type === 'image' ? (fileOf(b.url) ?? []) : [])).at(-1);
  return {
    ...(data !== undefined ? { data } : {}),
    words: response.content
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('')
      .trim(),
    refused: response.stopReason === 'refusal',
    costUsd: costOf(response),
  };
}
