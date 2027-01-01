/**
 * UAS site — the door of the phone. The phone opens a link such as
 * `uas-duxora1.vercel.app/r/<code>/#phone=<pass>` and this function becomes the
 * computer: every page, file and API call of the dashboard is carried to the
 * computer at home and the answer is streamed back. The site itself learns
 * nothing: the pass stays in the part after `#`, which a browser never sends,
 * and it is the computer that checks it.
 *
 * The rewrite `/r/(.*)` arrives here with the address line in `r`: the code,
 * then the path the phone asked for. The rest of the query belongs to that
 * path. The answer comes as small parts on a queue, so a chat streams while it
 * is written. The dashboard page itself gets one line written into it: where
 * its API lives on this site (`window.__UAS_API_BASE__`), so the app keeps
 * using relative paths, as it does at home.
 */
import { door } from './relay-lib.mjs';

export default async function handler(req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const asked = url.searchParams.get('r') ?? '';
  const slash = asked.indexOf('/');
  const code = slash === -1 ? asked : asked.slice(0, slash);
  let path = slash === -1 ? '/' : asked.slice(slash);
  // The query of the phone arrives beside `r`: it belongs to the path inside.
  const rest = new URLSearchParams();
  for (const [name, value] of url.searchParams) if (name !== 'r') rest.append(name, value);
  const query = rest.toString();
  if (query !== '') path += `${path.includes('?') ? '&' : '?'}${query}`;
  await door(req, res, code, path);
}
