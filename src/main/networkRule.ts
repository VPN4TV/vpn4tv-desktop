// VPN4TV: the rule «no VPN in this network» (vpn4tv/quietNetworks.ts) joined to
// the service and the settings.

import { networkInterfaces } from "node:os";

import { powerMonitor } from "electron";

import { ServiceStatus_Type } from "../shared/gen/daemon/started_service_pb";
import { writeServiceLogLine } from "./appLog";
import { managedService } from "./daemon";
import { daemonState } from "./state";
import { pausedByNetworkPreference, quietNetworksPreference } from "./vpn4tv";
import { type KnownNetwork, networksNow } from "./vpn4tv/knownNetworks";
import { QuietNetworks } from "./vpn4tv/quietNetworks";

/** The system tells an app of no change of the network; its addresses are compared instead, which costs nothing. */
const LOOK_MILLISECONDS = 5_000;
/** A system needs a moment to recognise a network, and a change comes as several. */
const SETTLE_MILLISECONDS = 2_000;

let rule: QuietNetworks | null = null;
/** The stop under way is the rule's own. */
let ownStop = false;

/** The network in which the VPN is off by the rule at this moment. */
export function ruleNetwork(): KnownNetwork | null {
  return rule?.here ?? null;
}

/** The app is about to connect by itself at its start: not in such a network. */
export async function networkHoldsBack(): Promise<boolean> {
  return (await rule?.holdsBack()) ?? false;
}

/** A person has pressed Connect. */
export function connectAsked(): void {
  rule?.asked();
}

export function quietNetworksChanged(): void {
  void rule?.lookAgain();
}

function addresses(): string {
  return Object.entries(networkInterfaces())
    .flatMap(([name, entries]) => (entries ?? []).map((entry) => `${name} ${entry.address}`))
    .filter((line) => !line.includes(" fe80:") && !line.endsWith(" 172.19.0.1"))
    .sort()
    .join("\n");
}

export function watchNetworks(connect: () => Promise<void>, changed: () => void): void {
  const made = new QuietNetworks({
    quiet: () => quietNetworksPreference.get(),
    now: networksNow,
    runsOrStarts: () =>
      daemonState.status === ServiceStatus_Type.STARTED || daemonState.status === ServiceStatus_Type.STARTING,
    isThere: () => daemonState.connection.phase === "connected",
    connect,
    disconnect: async () => {
      ownStop = true;
      try {
        daemonState.noteStopRequested();
        await managedService?.stopService({});
      } finally {
        ownStop = false;
      }
    },
    paused: () => pausedByNetworkPreference.get(),
    setPaused: (value) => {
      if (pausedByNetworkPreference.get() !== value) {
        pausedByNetworkPreference.set(value);
      }
    },
    log: (line) => {
      console.info(`vpn4tv: ${line}`);
      writeServiceLogLine({ warn: false, message: line });
    },
    changed,
  });
  rule = made;
  const wanted = () => quietNetworksPreference.get().length > 0 || pausedByNetworkPreference.get();
  daemonState.on("stop-requested", () => {
    if (!ownStop) {
      made.asked();
    }
  });
  let status = daemonState.status;
  daemonState.on("change", () => {
    if (daemonState.status !== status) {
      status = daemonState.status;
      // One the service has brought back, or has kept since before this app.
      if (status === ServiceStatus_Type.STARTED && wanted()) {
        void made.look();
      }
    }
  });
  let known = addresses();
  setInterval(() => {
    const now = addresses();
    if (now === known) {
      return;
    }
    known = now;
    changed();
    if (wanted()) {
      setTimeout(() => void made.look(), SETTLE_MILLISECONDS);
    }
  }, LOOK_MILLISECONDS).unref();
  powerMonitor.on("resume", () => {
    if (wanted()) {
      setTimeout(() => void made.look(), SETTLE_MILLISECONDS);
    }
  });
  if (wanted()) {
    void made.look();
  }
}
