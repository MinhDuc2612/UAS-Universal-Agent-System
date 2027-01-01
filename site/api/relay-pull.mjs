/**
 * UAS site — "what came for my code?" The computer on the phone owner's desk
 * calls this in its own rhythm: about once a second while the phone is around,
 * about once per quiet minute otherwise. The call is also the heartbeat that
 * says the computer is on.
 *
 * The computer brings its relay key; the phone never has one, so only the
 * computer can take requests out of the queue.
 */
import { CODE, bearer, json, redis, registerOrReject, text } from './relay-lib.mjs';

export default async function handler(req, res) {
  if (req.method !== 'GET') return text(res, 405, 'GET only');
  const url = new URL(req.url ?? '/', 'http://localhost');
  const code = url.searchParams.get('c') ?? '';
  const key = bearer(req);
  if (!CODE.test(code) || key === undefined) return text(res, 403, 'No relay access');
  const rejected = await registerOrReject(code, key);
  if (rejected === 'no-redis') return text(res, 503, 'The relay is not configured');
  if (rejected !== undefined) return text(res, 403, 'This code has another key');

  // One pipeline: take up to 32 requests, and say the computer is on.
  const answer = await redis([
    ['lpop', 'relay:req:' + code, '32'],
    ['set', 'relay:seen:' + code, '1', 'EX', 150],
  ]);
  if (answer === undefined) return text(res, 503, 'The relay is not configured');
  const requests = [];
  for (const value of answer[0].result ?? []) {
    try {
      requests.push(JSON.parse(value));
    } catch {
      // Not the computer's business how a broken value got here: skip it.
    }
  }
  return json(res, 200, { requests });
}
