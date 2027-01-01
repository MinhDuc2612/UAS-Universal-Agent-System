/**
 * UAS site — the shared parts of the relay for the owner's phone. Plain Node, no
 * packages: Upstash Redis answers over REST, so a fetch is enough. The relay has
 * three secrets, each with one job:
 *
 * - the code (in the link): says which computer the request is for.
 * - the pass (in the phone's address bar, after #): says who may use UAS. The
 *   computer checks it, not this site.
 * - the relay key (only in the computer's .env): says who may take requests and
 *   bring answers. The phone never has it, so nobody who only sees a code can
 *   read the queue or put words in UAS' mouth.
 */

export const CODE = /^[\w-]{20,64}$/;
export const ID = /^[\w-]{8,64}$/;
/** One queue value stays small: a request or one part of an answer. */
export const MAX_VALUE = 120_000;
/** The phone asks this often for the next part; the whole answer may take this long. */
export const PART_WAIT_MS = 200;
export const ANSWER_WAIT_MS = 90_000;
/** A quiet computer polls slowly; its "seen" key lives a little longer than that. */
export const SEEN_TTL_S = 150;
/** The computer registers its key once; a code that goes quiet forgets it. */
export const REGISTER_TTL_S = 30 * 24 * 3600;
/** A code takes this many phone requests per minute; more is a flood, not a phone. */
export const PER_MINUTE = 120;

import { createHash, randomBytes } from 'node:crypto';

/** One Redis pipeline. `commands` is an array of command arrays. */
export async function redis(commands) {
  // The Upstash integration of Vercel names the variables after the database
  // (`UAS_KV_...`); a database of one's own may use the standard names instead.
  const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.UAS_KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.UAS_KV_REST_API_TOKEN;
  if (url === undefined || token === undefined) return undefined;
  const response = await fetch(url + '/pipeline', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token },
    body: JSON.stringify(commands),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error('relay redis ' + response.status);
  return await response.json();
}

/** `Authorization: Bearer <token>` or nothing. */
export function bearer(req) {
  const header = req.headers.authorization;
  const token = /^Bearer (\S+)$/.exec(header ?? '')?.[1];
  return token === undefined || token === '' ? undefined : token;
}

export function sha(value) {
  return createHash('sha256').update(value).digest('hex');
}

/** A small JSON answer. Nothing of one computer is cached for another. */
export function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

export function text(res, status, message) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(message);
}

/**
 * The computer's first pull for a code keeps its key (hashed). Later pulls must
 * bring the same key; a mismatch is refused for as long as the code lives. The
 * `SET ... NX` decides the race between two computers: one wins, the other sees
 * the stored hash and is refused.
 */
export async function registerOrReject(code, key) {
  const hash = sha(code + ':' + key);
  const answer = await redis([
    ['set', 'relay:key:' + code, hash, 'EX', REGISTER_TTL_S, 'NX'],
    ['get', 'relay:key:' + code],
  ]);
  if (answer === undefined) return 'no-redis';
  return answer[1].result === hash ? undefined : 'wrong-key';
}

/** Not a door by itself: `door` serves the phone, this default export is only a name. */
export default function (req, res) {
  res.writeHead(404, { 'content-type': 'text/plain' }).end();
}

/**
 * The door of the phone: one request in, the computer's answer streamed back.
 * Part 0 says the status and the type; the parts with `c` carry bytes; `d` ends
 * the answer; `e` says the computer refused. The dashboard page itself gets one
 * line written into it: where its API lives on this site.
 */
export async function door(req, res, code, path) {
  if (!CODE.test(code) || path.length > 2000) return text(res, 404, 'No such door');
  const method = req.method ?? 'GET';
  const headers = {};
  for (const name of ['authorization', 'content-type', 'accept'])
    if (typeof req.headers[name] === 'string') headers[name] = req.headers[name];
  let body;
  if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
    try {
      const raw = await readBody(req, Math.floor(MAX_VALUE * 0.75));
      body = raw.length === 0 ? undefined : raw.toString('base64');
    } catch {
      return text(res, 413, 'This is too big for the relay');
    }
  }
  const id = randomId();
  const request = JSON.stringify({ id, m: method, p: path, h: headers, b: body });
  if (request.length > MAX_VALUE) return text(res, 413, 'This is too big for the relay');

  const answer = await redis([
    ['incr', 'relay:rate:' + code],
    ['expire', 'relay:rate:' + code, '60'],
    ['lpush', 'relay:req:' + code, request],
    ['expire', 'relay:req:' + code, '600'],
  ]);
  if (answer === undefined) return text(res, 503, 'The relay is not configured');
  if (answer[0].result > PER_MINUTE) return text(res, 429, 'Too many requests for this code');

  const key = 'relay:resp:' + id;
  const until = Date.now() + ANSWER_WAIT_MS;
  let sent = false;
  let html = '';
  let isHtml = false;
  let head;
  for (;;) {
    if (Date.now() > until) {
      if (!sent) return text(res, 504, 'The computer does not answer');
      return res.end();
    }
    const part = await take(key);
    if (part === undefined) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, PART_WAIT_MS));
      continue;
    }
    if (part.e !== undefined) {
      if (sent) return res.end();
      return text(res, 502, part.e === 'too big' ? 'This is too big for the relay' : 'The computer refused');
    }
    if (part.s !== undefined && part.h !== undefined) {
      head = answerHead(part);
      isHtml = (part.h['content-type'] ?? '').startsWith('text/html');
      if (!isHtml) {
        res.writeHead(part.s, head);
        sent = true;
      }
    }
    if (part.c !== undefined && method !== 'HEAD') {
      const chunk = Buffer.from(part.c, 'base64');
      if (isHtml) html += chunk.toString('utf8');
      else res.write(chunk);
    }
    if (part.d === 1) {
      if (isHtml && head !== undefined) {
        res.writeHead(head.status, head.headers);
        res.end(withBase(html, code));
      } else res.end();
      return;
    }
  }
}

/** One part of the answer, or nothing yet. */
async function take(key) {
  const answer = await redis([['lpop', key, '1']]);
  if (answer === undefined) return undefined;
  const value = Array.isArray(answer[0].result) ? answer[0].result[0] : answer[0].result;
  if (value === null || value === undefined) return undefined;
  try {
    const part = JSON.parse(value);
    return typeof part.i === 'number' ? part : undefined;
  } catch {
    return undefined;
  }
}

/** What this site may say to the phone: the type, nothing about caching. */
function answerHead(part) {
  const headers = { 'cache-control': 'no-store' };
  const type = part.h['content-type'];
  if (typeof type === 'string') headers['content-type'] = type;
  return { status: part.s, headers };
}

/** The dashboard learns where its API is on this site, right before it runs. */
function withBase(html, code) {
  const line = `<script>window.__UAS_API_BASE__ = "/r/${code}/";</script>`;
  return html.includes('</head>') ? html.replace('</head>', line + '</head>') : line + html;
}

/** The whole request body, capped: a part is small by design. */
function readBody(req, cap) {
  return new Promise((resolvePromise, rejectPromise) => {
    const parts = [];
    let size = 0;
    req.on('data', (part) => {
      size += part.length;
      if (size > cap) {
        rejectPromise(new Error('too big'));
        req.destroy();
        return;
      }
      parts.push(part);
    });
    req.on('end', () => resolvePromise(Buffer.concat(parts)));
    req.on('error', rejectPromise);
  });
}

/** A name for one answer: long enough that a stranger cannot guess it. */
function randomId() {
  return randomBytes(12).toString('base64url');
}
