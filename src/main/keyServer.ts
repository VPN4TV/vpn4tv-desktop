// VPN4TV: the ways to our key server as this app has them: past the tunnel of
// the running service, and by the mirrors of the signed list. Apart from
// profiles.ts, which the reports to support must not import.

import { ServiceStatus_Type } from "../shared/gen/daemon/started_service_pb";
import { writeServiceLogLine } from "./appLog";
import { Preference, preferenceSnapshot, removePreference, setPreference } from "./database";
import { daemonState } from "./state";
import { wholeFetch } from "./vpn4tv/httpAnswer";
import { Mirrors } from "./vpn4tv/mirrors";
import type { PollPlaces } from "./vpn4tv/pairingPoller";
import { type PastTunnelWay, parsePastTunnelWay, pastTunnelFetch } from "./vpn4tv/pastTunnel";
import { pollPlaces } from "./vpn4tv/pollPlaces";

// VPN4TV: the way past the tunnel of the running service (vpn4tv/pastTunnel.ts)
// as the last start gave it to the daemon; none while the service is down (the
// app goes direct anyway). Kept in the settings too: a service the daemon kept
// running through a restart or an update of the app still has its inbound.
export const pastTunnelPreference = new Preference<PastTunnelWay | null>(
  "vpn4tv_past_tunnel",
  null,
  parsePastTunnelWay,
);

export function wayPastTunnel(): PastTunnelWay | null {
  return daemonState.connection.phase === "connected" &&
    daemonState.status === ServiceStatus_Type.STARTED
    ? pastTunnelPreference.get()
    : null;
}

// VPN4TV: more doors to our key server (vpn4tv/mirrors.ts). The places the list
// lies in are other people's: nothing of ours goes with the request for it.
const MAXIMUM_LIST_BYTES = 256 * 1024;
export const mirrors = new Mirrors({
  keep: {
    get: (name) => preferenceSnapshot([name])[name],
    set: (name, value) => (value === null ? removePreference(name) : setPreference(name, value)),
  },
  ask: async (place, timeoutMs) => {
    const way = wayPastTunnel();
    const request = { timeoutMs, maximumBytes: MAXIMUM_LIST_BYTES };
    const response = await (way === null ? wholeFetch(place, request) : pastTunnelFetch(way, place, request));
    if (response.status !== 200) {
      throw new Error(`HTTP ${response.status}`);
    }
    return await response.text();
  },
  log: (line, warn) => writeServiceLogLine({ warn, message: line }),
});

/** Once a week while everything works, so that the list is there on the day it is needed. */
export function keepMirrors(): void {
  const look = (): void => void mirrors.refreshWeekly().catch(() => {});
  setTimeout(look, 5 * 60 * 1000).unref();
  setInterval(look, 24 * 60 * 60 * 1000).unref();
}

/** Where the add-key screen asks for the bot's answer. */
export function placesOfPoll(headers: Record<string, string>): PollPlaces {
  return pollPlaces(headers, wayPastTunnel, mirrors);
}

/** Where else what is served at our mirror can be reached: for the reports, when it cannot be at its own address. */
export function otherDoors(rest: string): string[] {
  return mirrors.at(rest);
}
