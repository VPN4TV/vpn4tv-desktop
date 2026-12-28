// VPN4TV: the download of a key, one chain for every way a key comes in: the
// pairing with the bot, a pasted or an opened link, the refresh. As Android's
// HwidService.fetchSubscription and Apple's InfraAnchor.fetch.
//
// Until 1.0.2 only the pairing's own requests knew the mirror. The profile it
// then created downloaded the key once more, from the link's own address and
// nowhere else, and so did a pasted link and every refresh. Where the network
// does not let api.vpn4tv.com through, the pairing brought the key by the
// mirror and ended with "fetch failed" all the same, each time (2026-12-28).

import { isOwnServer, mirrorUrl, otherAddress } from "./infra";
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

/** One request, one limit for all of it. Resolves with any answer of the server, rejects when none came. */
export type Ask = (url: string, timeoutMs: number) => Promise<Response>;

export interface KeyWays {
  /** The app's usual way: through the tunnel while it is up. */
  usual: Ask;
  /** Past the tunnel; null while there is none to go past. Asked before each use: a tunnel comes and goes. */
  past: () => Ask | null;
  /** The mirror by its address, for our own links. */
  anchor: Ask;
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

/**
 * What the key's server answers: the first 2xx, else the last answer that came.
 *
 * The usual way first, and when that fails for any reason but the server's own
 * answer, the same address once past the tunnel. A link of ours is asked at
 * our other address next (no answer or an error status sends it there; what
 * that one answers is final), then at the mirror without its name.
 */
export async function downloadKey(url: string, ways: KeyWays, options: KeyDownloadOptions): Promise<Response> {
  const { pastFirst, timeoutMs, quickTimeoutMs = QUICK_TIMEOUT_MS, pauseMs = PAUSE_MS, totalMs = TOTAL_MS } = options;
  const other = otherAddress(url);
  const addresses = other === null ? [url] : [url, other];
  const last = addresses[addresses.length - 1];
  const end = Date.now() + totalMs;
  const reasons: string[] = [];
  // Set by attempt() below, which the type checker does not follow.
  let answer = null as Response | null;

  const finish = (response: Response, from: string): Response => {
    if (reasons.length > 0) {
      options.note(`key: ${reasons.join("; ")}${response.ok ? `; ${from} answered HTTP ${response.status}` : ""}`, response.ok);
    }
    return response;
  };
  /** One request. Anything but a 2xx is remembered: a reason, and the answer if there was one. */
  const attempt = async (ask: Ask, address: string, from: string): Promise<{ response: Response | null; late: boolean }> => {
    // With an answer in hand there is less to wait for.
    const limit = Math.min(address !== last || answer !== null ? quickTimeoutMs : timeoutMs, end - Date.now());
    if (limit <= 0) {
      return { response: null, late: false };
    }
    try {
      const response = await ask(address, limit);
      if (!response.ok) {
        answer = response;
        reasons.push(`${from} answered HTTP ${response.status}`);
      }
      return { response, late: false };
    } catch (error) {
      reasons.push(`${from} failed: ${shortReason(error, limit).replace(/^past the tunnel: /u, "")}`);
      return { response: null, late: timedOut(error) };
    }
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
  if (isOwnServer(url)) {
    const from = "the mirror's address";
    const { response } = await attempt(ways.anchor, mirrorUrl(url), from);
    if (response !== null) {
      return finish(response, from);
    }
  }
  if (answer !== null) {
    return finish(answer, "");
  }
  options.note(`key: ${reasons.join("; ")}`, false);
  throw new KeyServerUnreachable(reasons);
}
