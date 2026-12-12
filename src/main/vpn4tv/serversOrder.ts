// VPN4TV: a refreshed subscription that lists the same servers in another
// order, as Android's SubscriptionUpdater.store.
//
// Our server ranks the keys of long subscriptions every few hours. The profile
// follows the order of the keys (the lists of the groups, the port of each
// bridge), so such a refresh gave another text, and a profile that differs
// from the stored one restarts the running service: every connection dropped
// for nothing (2026-12-12). While the profile's service runs, a refresh that
// only changes the order leaves the stored profile alone; the new order is
// written by the next refresh that finds the service down or brings a real
// change.
//
// The order alone is told apart by a record next to the profile: the mark of
// the profile the last refresh stored, so that a profile anything else rewrote
// since is never taken for it, and the mark of its servers.

import { createHash } from "node:crypto";

import { BRIDGE_CONFIG_KEY, generateConfig, type GenerateOptions } from "./generator";
import { parseSubscription } from "./parser";
import { asObject, parseJsonObject, str } from "./support";

/** In place of the random client id of the xray bridge, so that marks compare. */
const MARK_XRAY_ID = "00000000-0000-4000-8000-000000000000";

function mark(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * One mark for a set of servers, whatever order the subscription lists them
 * in: the mark of the profile generated from the same servers put in an order
 * of their own. Two subscriptions with the same mark differ in order only;
 * anything else that reaches the profile (a server's settings, a setting of
 * the app, a generator of another version) changes the mark too.
 */
export function serversMark(subscription: string, options: GenerateOptions = {}): string {
  const proxies = parseSubscription(subscription)
    .map((proxy) => ({ key: JSON.stringify(proxy), proxy }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((entry) => entry.proxy);
  return mark(generateConfig(proxies, { ...options, xrayId: MARK_XRAY_ID }));
}

/** The record kept next to a stored profile: the profile it describes and its servers. */
export function serversRecord(profile: string, servers: string): string {
  return `${mark(profile)}\n${servers}\n`;
}

/** What a refresh does with the profile it generated. */
export type RefreshStep = "same" | "keep-order" | "write";

export function refreshStep(refresh: {
  /** The stored profile; null when there is none. */
  stored: string | null;
  generated: string;
  /** The record next to the stored profile; null when there is none. */
  record: string | null;
  /** [serversMark] of the subscription the profile was generated from. */
  servers: string;
  /** The profile's service is up or starting. */
  running: boolean;
}): RefreshStep {
  if (refresh.stored === refresh.generated) {
    return "same";
  }
  const orderOnly =
    refresh.stored !== null &&
    refresh.record !== null &&
    refresh.record === serversRecord(refresh.stored, refresh.servers);
  return orderOnly && refresh.running ? "keep-order" : "write";
}

/**
 * The client id of the xray bridge in a generated profile. A refresh keeps it:
 * the generator draws a new one otherwise, and a subscription with an xhttp
 * key then gave another profile, and a restart of the service, at every
 * refresh that brought nothing new.
 */
export function xrayIdOf(profile: string): string | undefined {
  const root = parseJsonObject(profile);
  const bridges = root === null ? null : asObject(root[BRIDGE_CONFIG_KEY]);
  const xray = bridges === null ? null : asObject(bridges.xray);
  const inbounds = xray === null ? undefined : (xray.inbounds as unknown);
  if (!Array.isArray(inbounds)) {
    return undefined;
  }
  for (const inbound of inbounds) {
    const settings = asObject(asObject(inbound)?.settings);
    const clients = settings === null ? undefined : (settings.clients as unknown);
    if (Array.isArray(clients)) {
      const id = str(asObject(clients[0]), "id");
      if (id !== "") {
        return id;
      }
    }
  }
  return undefined;
}
