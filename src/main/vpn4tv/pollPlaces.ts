// VPN4TV: our server, its mirror and the mirrors of the signed list, as places
// for the question of the add-key screen (pairingPoller.ts).

import { INFRA_ANCHOR, anchorFetch, anchorOf } from "./infra";
import type { Mirrors } from "./mirrors";
import type { PollPlace, PollPlaces } from "./pairingPoller";
import { type PastTunnelWay, pastTunnelFetch } from "./pastTunnel";

const MAIN = "https://api.vpn4tv.com";
const MIRROR = `https://${INFRA_ANCHOR.name}`;
/** Half a minute to connect, and as much for the answer: the server holds it for 25 s. */
const TIMEOUT_MS = 60_000;
const MAXIMUM_ANSWER_BYTES = 16 * 1024 * 1024;

/**
 * [way] is past the tunnel, null while there is none. A key whose time is over leaves a tunnel with nothing behind it,
 * and a good tunnel opens what the network has closed: both ways are asked.
 */
export function pollPlaces(
  headers: Record<string, string>,
  way: () => PastTunnelWay | null,
  mirrors: Pick<Mirrors, "last" | "list" | "refresh" | "worked">,
): PollPlaces {
  const at = (base: string, id: string, addresses: string[]): PollPlace[] => {
    // redeliver=1: the server keeps a key it has handed out for three minutes and gives it again to the next question for
    // the id: an answer can be lost on the way, or go to a place that is not waited for any more.
    const url = `${base}/poll?uuid=${encodeURIComponent(id)}&redeliver=1`;
    const place = (name: string, fetched: (request: Parameters<typeof anchorFetch>[1]) => Promise<Response>): PollPlace => ({
      name,
      ask: async (connected, signal) => {
        const response = await fetched({ headers, timeoutMs: TIMEOUT_MS, maximumBytes: MAXIMUM_ANSWER_BYTES, connected, signal });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        return await response.text();
      },
    });
    const past = way();
    return [
      place(base, (request) => anchorFetch(url, request, anchorOf(url))),
      ...addresses.slice(0, 1).map((address) => place(`${base} by its address`, (request) => anchorFetch(url, request, anchorOf(url, address)))),
      ...(past === null ? [] : [place(`${base} past the tunnel`, (request) => pastTunnelFetch(past, url, request))]),
    ];
  };
  return {
    usual: (id) => [...at(MAIN, id, []), ...at(MIRROR, id, [INFRA_ANCHOR.ip])],
    known: (id) => {
      const last = mirrors.last();
      return last === null ? [] : at(last.base, id, last.addresses);
    },
    others: async (id) => {
      await mirrors.refresh();
      return (mirrors.list()?.mirrors ?? []).flatMap((mirror) => at(mirror.base, id, mirror.addresses));
    },
    answered: (place) => mirrors.worked(`${place.name.split(" ")[0]}/`),
  };
}
