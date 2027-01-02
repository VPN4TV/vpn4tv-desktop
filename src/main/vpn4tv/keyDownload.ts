// VPN4TV: the download of a key, one chain for every way a key comes in: the
// pairing with the bot, a pasted or an opened link, the refresh. As Android's
// HwidService.fetchSubscription and Apple's InfraAnchor.fetch.
//
// Until 1.0.2 only the pairing's own requests knew the mirror. The profile it
// then created downloaded the key once more, from the link's own address and
// nowhere else, and so did a pasted link and every refresh. Where the network
// does not let api.vpn4tv.com through, the pairing brought the key by the
// mirror and ended with "fetch failed" all the same, each time (2026-12-28).

import { isOwnServer, mirrorUrl, otherAddress, pathAtOurs } from "./infra";
import type { Mirror } from "./mirrorList";
import type { Mirrors } from "./mirrors";
import { shortReason } from "./outlineDynamic";

/**
 * The address in a link of ours before the other one: two tries of 5 s each, a
 * hard limit for the whole request, as Android 5.4.4 (54402). Where api is
 * blocked (the SYN or the TLS handshake dropped) the full wait kept the client
 * on it while the mirror answers at once on the same networks. The last
 * address keeps the full wait, within the limit for all of it together: the
 * key's other operations (delete, rename) wait for the download to end.
 */
const QUICK_ATTEMPTS = 2;
const QUICK_TIMEOUT_MS = 5_000;
const PAUSE_MS = 1_000;
const TOTAL_MS = 60_000;
/** For one door of ours when there are more behind it: where all of them are closed, the next should not wait half a minute. */
const DOOR_TIMEOUT_MS = 15_000;
/** For the mirrors of the list together, when neither of our two addresses has answered. */
const DOORS_TOTAL_MS = 45_000;

/** One request, one limit for all of it. Resolves with any answer of the server, rejects when none came. */
export type Ask = (url: string, timeoutMs: number) => Promise<Response>;

export interface KeyWays {
  /** The app's usual way: through the tunnel while it is up. */
  usual: Ask;
  /** Past the tunnel; null while there is none to go past. Asked before each use: a tunnel comes and goes. */
  past: () => Ask | null;
  /** To a server of ours by its address: the one of our own mirror when none is given. */
  anchor: (url: string, timeoutMs: number, address?: string) => Promise<Response>;
  /** More doors to our server than the two the app comes with. */
  mirrors: Pick<Mirrors, "last" | "list" | "refresh" | "worked">;
}

export interface KeyDownloadOptions {
  /** Past the tunnel first: the servers of the key in use are most likely gone, and the tunnel with them. */
  pastFirst: boolean;
  timeoutMs: number;
  /** Told once, and only when the key did not come straight from the link: who failed, how, and what came of it. */
  note: (line: string, came: boolean) => void;
  quickTimeoutMs?: number;
  pauseMs?: number;
  totalMs?: number;
  doorTimeoutMs?: number;
}

/** Nothing answered, by any way. The message says who and why, without the key's path or addresses. */
export class KeyServerUnreachable extends Error {
  constructor(reasons: string[]) {
    super(reasons.join("; "));
    this.name = "KeyServerUnreachable";
  }
}

function timedOut(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

/** The link without what is secret in it. */
function shown(url: string): string {
  try {
    const { protocol, host } = new URL(url);
    return `${protocol}//${host}/…`;
  } catch {
    return "the link";
  }
}

/** What a try at a door gave: a good answer, or the server's refusal there, and why the ways that failed did. */
interface Through {
  good: Response | null;
  refused: Response | null;
  from: string;
  url: string;
  reasons: string[];
}

/**
 * What the key's server answers: the first 2xx, else the last answer that came.
 *
 * The usual way first, and when that fails for any reason but the server's own
 * answer, the same address once past the tunnel. A link of ours is asked at
 * our other address next (no answer or an error status sends it there; what
 * that one answers is final). When neither has answered at all, at the mirror
 * without its name and at every mirror of the signed list, all at once; the
 * mirror that let us in within the last day comes before everything.
 */
export async function downloadKey(url: string, ways: KeyWays, options: KeyDownloadOptions): Promise<Response> {
  const {
    pastFirst,
    timeoutMs,
    quickTimeoutMs = QUICK_TIMEOUT_MS,
    pauseMs = PAUSE_MS,
    totalMs = TOTAL_MS,
    doorTimeoutMs = DOOR_TIMEOUT_MS,
  } = options;
  const other = otherAddress(url);
  const addresses = other === null ? [url] : [url, other];
  const last = addresses[addresses.length - 1];
  const rest = pathAtOurs(url);
  const reasons: string[] = [];
  // What one of our two addresses said, and what a mirror of the list did: the latter may be out of order itself, so it is
  // said only when nobody else has answered. Set by functions below, which the type checker does not follow.
  let answer = null as Response | null;
  let refused = null as Response | null;

  const finish = (response: Response, from: string): Response => {
    if (reasons.length > 0) {
      options.note(`key: ${reasons.join("; ")}${response.ok ? `; ${from} answered HTTP ${response.status}` : ""}`, response.ok);
    }
    return response;
  };
  /** One request, and why it was not a good one. */
  const one = async (ask: Ask, address: string, from: string, limit: number): Promise<{ response: Response | null; reason: string | null; late: boolean }> => {
    try {
      const response = await ask(address, limit);
      return { response, reason: response.ok ? null : `${from} answered HTTP ${response.status}`, late: false };
    } catch (error) {
      return { response: null, reason: `${from} failed: ${shortReason(error, limit).replace(/^past the tunnel: /u, "")}`, late: timedOut(error) };
    }
  };
  /** One mirror of the list, by every way there is to it. */
  const through = async (mirror: Mirror): Promise<Through> => {
    const address = `${mirror.base}${rest ?? ""}`;
    const from = `the mirror ${mirror.host}`;
    const result: Through = { good: null, refused: null, from, url: address, reasons: [] };
    const past = ways.past();
    const all: [Ask, string][] = [
      ...(past === null ? [] : [[past, `${from} past the tunnel`] as [Ask, string]]),
      [ways.usual, from],
      ...mirror.addresses.slice(0, 1).map((ip): [Ask, string] => [(link, limit) => ways.anchor(link, limit, ip), `${from} by its address`]),
    ];
    for (const [ask, name] of all) {
      const { response, reason } = await one(ask, address, name, doorTimeoutMs);
      if (response?.ok) {
        result.good = response;
        return result;
      }
      if (reason !== null) {
        result.reasons.push(reason);
      }
      if (response !== null && response.status >= 400 && response.status < 500) {
        result.refused ??= response;
      }
    }
    return result;
  };
  const takeThrough = (result: Through): Response | null => {
    reasons.push(...result.reasons);
    refused ??= result.refused;
    if (result.good === null) {
      return null;
    }
    ways.mirrors.worked(result.url);
    return finish(result.good, result.from);
  };

  const door = rest === null ? null : ways.mirrors.last();
  if (door !== null) {
    const taken = takeThrough(await through(door));
    if (taken !== null) {
      return taken;
    }
  }

  const end = Date.now() + totalMs;
  /** One of our two addresses. Anything but a 2xx is remembered: a reason, and the answer if there was one. */
  const attempt = async (ask: Ask, address: string, from: string): Promise<{ response: Response | null; late: boolean }> => {
    // With an answer in hand there is less to wait for.
    const own = address !== last || answer !== null ? quickTimeoutMs : rest === null ? timeoutMs : doorTimeoutMs;
    const limit = Math.min(own, end - Date.now());
    if (limit <= 0) {
      return { response: null, late: false };
    }
    const { response, reason, late } = await one(ask, address, from, limit);
    if (reason !== null) {
      reasons.push(reason);
    }
    if (response !== null && !response.ok) {
      answer = response;
    }
    return { response, late };
  };
  const goPast = async (address: string): Promise<Response | null> => {
    const past = ways.past();
    return past === null ? null : (await attempt(past, address, `${shown(address)} past the tunnel`)).response;
  };

  if (pastFirst) {
    for (const address of addresses) {
      const response = await goPast(address);
      if (response?.ok) {
        return finish(response, `${shown(address)} past the tunnel`);
      }
    }
  }
  for (const address of addresses) {
    for (let tries = address === last ? 1 : QUICK_ATTEMPTS, first = true; tries > 0; tries -= 1, first = false) {
      let from = shown(address);
      let { response, late } = await attempt(ways.usual, address, from);
      if (response === null && first && !pastFirst) {
        response = await goPast(address);
        from = `${from} past the tunnel`;
      }
      if (response !== null) {
        if (response.ok) {
          ways.mirrors.worked(address);
        }
        if (response.ok || address === last) {
          return finish(response, from);
        }
        break;
      }
      if (!late) {
        break;
      }
      if (tries > 1) {
        await new Promise((resolve) => setTimeout(resolve, pauseMs));
      }
    }
  }
  if (rest !== null && isOwnServer(url)) {
    const from = "the mirror's address";
    const address = mirrorUrl(url);
    if (answer !== null) {
      // One of ours was reached and refused: the way is open, other doors would hear the same.
      const { response } = await attempt(ways.anchor, address, from);
      if (response !== null) {
        return finish(response, from);
      }
    } else {
      const own = one(ways.anchor, address, from, timeoutMs).then(
        ({ response, reason }): Through => ({
          good: response?.ok ? response : null,
          refused: response?.ok ? null : response,
          from,
          url: address,
          reasons: reason === null ? [] : [reason],
        }),
      );
      const listed = ways.mirrors
        .refresh()
        .catch(() => undefined)
        .then(() => (ways.mirrors.list()?.mirrors ?? []).filter((mirror) => mirror.base !== door?.base).map(through));
      const taken = await firstGood(own, listed, takeThrough);
      if (taken !== null) {
        return taken;
      }
    }
  }
  const told = answer ?? refused;
  if (told !== null) {
    return finish(told, "");
  }
  options.note(`key: ${reasons.join("; ")}`, false);
  throw new KeyServerUnreachable(reasons);
}

/** The first of the tries that [take] takes for good; the others of the list begin as soon as the list is there. */
function firstGood(
  own: Promise<Through>,
  listed: Promise<Promise<Through>[]>,
  take: (result: Through) => Response | null,
): Promise<Response | null> {
  return new Promise((resolve) => {
    let open = 2;
    let over = false;
    const ended = (result: Through | null): void => {
      open -= 1;
      if (over) {
        return;
      }
      const taken = result === null ? null : take(result);
      if (taken !== null || open === 0) {
        over = true;
        clearTimeout(timer);
        resolve(taken);
      }
    };
    const timer = setTimeout(() => {
      over = true;
      resolve(null);
    }, DOORS_TOTAL_MS);
    void own.then(ended);
    void listed.then((tries) => {
      open += tries.length;
      tries.forEach((one) => void one.then(ended));
      ended(null);
    });
  });
}
