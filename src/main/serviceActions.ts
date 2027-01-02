// VPN4TV: what a person does with the VPN outside the window: the icon's menus
// and the orders from outside (vpn4tv/orders.ts).

import type { Group } from "../shared/gen/daemon/started_service_pb";
import { managedService, startedService } from "./daemon";
import { preferredLocale } from "./locale";
import { connectAsked } from "./networkRule";
import { startSelectedProfile } from "./profiles";
import { daemonState } from "./state";
import { byCountry } from "./vpn4tv/serverCountry";

/** The group the servers are switched in; the core's other groups say nothing to a person. */
export function serverGroup(): Group | null {
  return (
    daemonState.groups.find((group) => group.type === "selector" && group.selectable) ??
    daemonState.groups.find((group) => group.selectable) ??
    null
  );
}

export async function startByUser(): Promise<void> {
  connectAsked();
  await startSelectedProfile();
}

export async function stopByUser(): Promise<void> {
  daemonState.noteStopRequested();
  await managedService?.stopService({});
}

/**
 * A real switch also closes the open connections: the core leaves them on the
 * server they were opened through (as dashboard api switchServer and Android
 * ServersScreen.selectServer).
 */
export async function switchServer(groupTag: string, tag: string): Promise<void> {
  if (daemonState.groups.find((group) => group.tag === groupTag)?.selected === tag) {
    return;
  }
  await startedService?.selectOutbound({ groupTag, outboundTag: tag });
  await startedService?.closeAllConnections({});
}

/** The one that answers fastest by the delays known now; the first while none has one. */
export function fastest<T extends { urlTestDelay: number }>(items: readonly T[]): T {
  return items.reduce((best, item) =>
    item.urlTestDelay > 0 && (best.urlTestDelay <= 0 || item.urlTestDelay < best.urlTestDelay) ? item : best,
  );
}

/** A server by its name, the fastest one of a country by the country's name or letters, or «auto». */
export async function chooseServer(wanted: string): Promise<void> {
  for (let waited = 0; serverGroup() === null && waited < 50; waited++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const group = serverGroup();
  if (group === null) {
    return;
  }
  const same = (text: string) => text.toLocaleLowerCase() === wanted.toLocaleLowerCase();
  const country = byCountry(group.items, (item) => item.tag, preferredLocale()).countries.find(
    ({ code, name }) => same(code) || same(name),
  );
  const found =
    group.items.find((item) => same(item.tag)) ??
    (country === undefined ? undefined : fastest(country.items)) ??
    group.items.find((item) => item.tag.toLocaleLowerCase().startsWith(wanted.toLocaleLowerCase()));
  if (found !== undefined) {
    await switchServer(group.tag, found.tag);
  }
}
