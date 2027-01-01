/**
 * UAS site — the computer brings the answer to one phone request, part by part.
 * Part 0 carries the status and the headers; the parts with `c` carry bytes;
 * the part with `d: 1` ends the answer. The phone's request waits and picks the
 * parts up as they arrive, so a chat answer streams like it does at home.
 */
import { CODE, ID, bearer, json, redis, registerOrReject, text } from './relay-lib.mjs';

export default async function handler(req, res) {
  if (req.method !== 'POST') return text(res, 405, 'POST only');
  let body;
  try {
    body = JSON.parse(await readBody(req, 200_000));
  } catch {
    return text(res, 400, 'The part is not valid JSON');
  }
  const { c: code, id, part } = body ?? {};
  const key = bearer(req);
  if (
    !CODE.test(code ?? '') ||
    !ID.test(id ?? '') ||
    typeof part !== 'object' ||
    part === null ||
    typeof part.i !== 'number' ||
    !Number.isInteger(part.i) ||
    part.i < 0 ||
    part.i > 1000 ||
    (part.c !== undefined && (typeof part.c !== 'string' || part.c.length > 100_000)) ||
    (part.h !== undefined && typeof part.h !== 'object') ||
    (part.s !== undefined && (!Number.isInteger(part.s) || part.s < 100 || part.s > 599))
  )
    return text(res, 400, 'The part is not shaped right');
  if (key === undefined) return text(res, 403, 'No relay access');
  const rejected = await registerOrReject(code, key);
  if (rejected === 'no-redis') return text(res, 503, 'The relay is not configured');
  if (rejected !== undefined) return text(res, 403, 'This code has another key');

  const answer = await redis([
    ['rpush', 'relay:resp:' + id, JSON.stringify(part)],
    ['expire', 'relay:resp:' + id, '600'],
  ]);
  if (answer === undefined) return text(res, 503, 'The relay is not configured');
  return json(res, 200, { ok: true });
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
    req.on('end', () => resolvePromise(Buffer.concat(parts).toString('utf8')));
    req.on('error', rejectPromise);
  });
}
