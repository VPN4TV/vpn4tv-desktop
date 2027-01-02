// VPN4TV: the seam between the upstream profile machinery and our converter.
//
// The backend serves subscriptions in whatever shape the user's plan uses —
// proxy URIs, an Xray JSON config, base64, an AmneziaVPN payload — while
// sing-box only accepts its own config. Every remote fetch therefore goes
// through here, exactly like SubscriptionUpdater on Apple and the converter on
// Android.

import { Preference } from "../database";
import { generateConfig, type GenerateOptions, type PerAppProxy } from "./generator";
import { generationOfHeader } from "./generation";
import {
  deviceHeaders,
  newHwid,
  parseUserInfo,
  type DeviceIdentity,
  type SubscriptionUserInfo,
} from "./onboarding";
import type { KnownNetwork } from "./knownNetworks";
import { generateSkippingRefused } from "./outboundSkip";
import { parseSubscription } from "./parser";
import { parseNameList } from "./russiaDirect";
import { serversMark, xrayIdOf } from "./serversOrder";

const hwidPreference = new Preference<string>("vpn4tv_hwid", "", (value) =>
  typeof value === "string" ? value : "",
);

/** Stable per-install id, created on first use and kept in the settings database. */
export function hwid(): string {
  const stored = hwidPreference.get();
  if (stored.length > 0) {
    return stored;
  }
  const created = newHwid();
  hwidPreference.set(created);
  return created;
}

export function identity(version: string): DeviceIdentity {
  return { hwid: hwid(), version };
}

/** Headers every subscription request carries (x-device-os drives the backend). */
export function subscriptionHeaders(version: string): Record<string, string> {
  return deviceHeaders(identity(version));
}

export class EmptySubscriptionError extends Error {
  constructor() {
    super("No servers found in the subscription.");
    this.name = "EmptySubscriptionError";
  }
}

/**
 * Convert fetched subscription content into a sing-box profile.
 *
 * A response that already is a sing-box config passes through untouched, so
 * users who paste a plain config keep working. Anything else is parsed and
 * regenerated — including the bridge configs, which travel inside the profile
 * under the private "vpn4tv" key for the core to start.
 */
export function convertSubscription(content: string, stored?: string): string {
  const proxies = parseSubscription(content);
  if (proxies.length === 0) {
    throw new EmptySubscriptionError();
  }
  // A refresh keeps the xray bridge's client id of the stored profile: with a
  // new one each time, a subscription with an xhttp key never gave the same
  // profile twice, and every refresh restarted the service.
  return generateConfig(proxies, {
    ...generateOptions(),
    xrayId: stored === undefined ? undefined : xrayIdOf(stored),
  });
}

/**
 * [convertSubscription] checked by the core (`check` rejects with its error):
 * without the server it refuses, if there is one. Such a server used to keep
 * the whole key from being added or refreshed (outboundSkip.ts).
 */
export async function convertCheckedSubscription(
  content: string,
  stored: string | undefined,
  check: (config: string) => Promise<void>,
  errorText: (error: unknown) => string,
  onSkip: (tag: string, reason: string) => void = () => {},
): Promise<string> {
  const proxies = parseSubscription(content);
  if (proxies.length === 0) {
    throw new EmptySubscriptionError();
  }
  const options = { ...generateOptions(), xrayId: stored === undefined ? undefined : xrayIdOf(stored) };
  return await generateSkippingRefused(
    proxies,
    (servers) => generateConfig(servers, options),
    check,
    errorText,
    (proxy, reason) => {
      console.warn(`vpn4tv: skipping '${proxy.tag}': the core refused it: ${reason}`);
      onSkip(proxy.tag, reason);
    },
  );
}

function generateOptions(): GenerateOptions {
  return { fakeDns: fakeDnsEnabled(), lanBypass: lanBypassEnabled(), perApp: perAppProxy() };
}

/** [serversMark] of a subscription under the settings its profile is generated with. */
export function subscriptionServersMark(content: string): string {
  return serversMark(content, generateOptions());
}

const fakeDnsPreference = new Preference<boolean>(
  "vpn4tv-fake-dns",
  true,
  (value) => value !== false,
);

/** FakeDNS is on unless the user turned it off (it bypasses DNS blocking). */
export function fakeDnsEnabled(): boolean {
  return fakeDnsPreference.get();
}

const lanBypassPreference = new Preference<boolean>(
  "vpn4tv-lan-bypass",
  true,
  (value) => value !== false,
);

/** LAN stays off the tunnel unless the user asks for the opposite. */
export function lanBypassEnabled(): boolean {
  return lanBypassPreference.get();
}

const autoConnectPreference = new Preference<boolean>(
  "vpn4tv-auto-connect",
  false,
  (value) => value === true,
);

/** Connect as soon as the app starts, when the user asked for it. */
export function autoConnectEnabled(): boolean {
  return autoConnectPreference.get();
}

const proxyModePreference = new Preference<boolean>("vpn4tv-proxy-mode", false, (value) => value === true);

/** A door for the programs that are told of it, instead of a tunnel for all of them (localProxy.ts). */
export function proxyModeEnabled(): boolean {
  return proxyModePreference.get();
}

const killSwitchPreference = new Preference<boolean>("vpn4tv-kill-switch", false, (value) => value === true);

/**
 * A VPN that has dropped leaves the computer without the internet, not with the
 * one past it: the service holds the block (boxdd/kill_switch.go). Not on macOS,
 * where it has none.
 */
export function killSwitchEnabled(): boolean {
  return process.platform !== "darwin" && killSwitchPreference.get();
}

export function parseNetworks(value: unknown): KnownNetwork[] {
  if (!Array.isArray(value)) {
    throw new Error("invalid list of networks");
  }
  return (value as unknown[]).map((entry) => {
    const { id, name } = (entry ?? {}) as Partial<KnownNetwork>;
    if (typeof id !== "string" || typeof name !== "string") {
      throw new Error("invalid list of networks");
    }
    return { id, name };
  });
}

/** The networks in which the VPN turns itself off (quietNetworks.ts). */
export const quietNetworksPreference = new Preference<KnownNetwork[]>("vpn4tv-quiet-networks", [], parseNetworks);

/** The rule about them has turned it off and owes it back. */
export const pausedByNetworkPreference = new Preference<boolean>(
  "vpn4tv-paused-by-network",
  false,
  (value) => value === true,
);

/** The version the saved keys were last made by: another one may make them better. */
export const keysMadeByPreference = new Preference<string>("vpn4tv-keys-made-by", "", (value) =>
  typeof value === "string" ? value : "",
);

const PER_APP_OFF: PerAppProxy = { mode: "off", apps: [] };

export function parsePerAppProxy(value: unknown): PerAppProxy {
  if (typeof value !== "object" || value === null) {
    throw new Error("invalid per-app proxy preference");
  }
  const candidate = value as Record<string, unknown>;
  const mode = candidate.mode;
  if (mode !== "off" && mode !== "exclude" && mode !== "include") {
    throw new Error("invalid per-app proxy mode");
  }
  const apps = candidate.apps;
  if (!Array.isArray(apps) || apps.some((app) => typeof app !== "string")) {
    throw new Error("invalid per-app proxy application list");
  }
  return { mode, apps: apps as string[] };
}

const perAppPreference = new Preference<PerAppProxy>(
  "vpn4tv-per-app",
  PER_APP_OFF,
  parsePerAppProxy,
);

/** Split tunnelling by executable name (the desktop answer to per-app proxy). */
export function perAppProxy(): PerAppProxy {
  return perAppPreference.get();
}

// ---- "Russia direct" ----

const UKRAINIAN_TIME_ZONES = new Set(["Europe/Kyiv", "Europe/Kiev", "Europe/Uzhgorod", "Europe/Zaporozhye"]);

/** The system time zone is Ukraine's (the dashboard's settings screen checks the same list). */
export function inUkrainianTimeZone(): boolean {
  try {
    return UKRAINIAN_TIME_ZONES.has(Intl.DateTimeFormat().resolvedOptions().timeZone);
  } catch {
    return false;
  }
}

const allThroughVpnPreference = new Preference<boolean | null>(
  "vpn4tv-all-through-vpn",
  null,
  (value) => (typeof value === "boolean" ? value : null),
);

/**
 * "Everything through VPN". Off by default: Russian sites and services go
 * direct ("Russia direct"), for everyone without a question, updated installs
 * included. On by default in Ukrainian time zones, where Russian sites are
 * blocked locally, until the user picks a side: the default is read anew while
 * the setting has no entry.
 */
export function allThroughVpnEnabled(): boolean {
  return allThroughVpnPreference.get() ?? inUkrainianTimeZone();
}

/** What our server said about "Russia direct" for a subscription. */
interface RuDirectHeaders {
  /** x-vpn4tv-ru-direct: 0 — no Russia direct for this subscription. */
  off: boolean;
  /** x-vpn4tv-ru-vpn — more names kept on the VPN. */
  extra: string[];
}

function ruDirectPreference(profileId: string): Preference<RuDirectHeaders | null> {
  return new Preference<RuDirectHeaders | null>(`vpn4tv_ru_direct_${profileId}`, null, (value) => {
    const candidate = value as Partial<RuDirectHeaders> | null;
    if (typeof candidate !== "object" || candidate === null) {
      return null;
    }
    return {
      off: candidate.off === true,
      extra: Array.isArray(candidate.extra)
        ? candidate.extra.filter((name): name is string => typeof name === "string")
        : [],
    };
  });
}

/**
 * Keep what our server said about "Russia direct" for this profile, from a
 * successful response. Returns whether it differs from what was kept (nothing
 * kept = on, no extra names), so only a real change asks for a reload.
 */
export function rememberRuDirect(profileId: string, headers: Headers): boolean {
  const next: RuDirectHeaders = {
    off: headers.get("x-vpn4tv-ru-direct")?.trim() === "0",
    extra: parseNameList(headers.get("x-vpn4tv-ru-vpn")),
  };
  const preference = ruDirectPreference(profileId);
  const kept = preference.get() ?? { off: false, extra: [] };
  const changed = kept.off !== next.off || kept.extra.join(",") !== next.extra.join(",");
  if (changed) {
    preference.set(next.off || next.extra.length > 0 ? next : null);
  }
  return changed;
}

/** Our server turned "Russia direct" off for this profile. */
export function ruDirectOff(profileId: string): boolean {
  return ruDirectPreference(profileId).get()?.off === true;
}

/** Names our server keeps on the VPN for this profile, besides the built-in exceptions. */
export function ruVpnExtra(profileId: string): string[] {
  return ruDirectPreference(profileId).get()?.extra ?? [];
}

// ---- per-profile subscription metadata (expiry / traffic) ----


function userInfoPreference(profileId: string): Preference<string> {
  return new Preference<string>(`vpn4tv_userinfo_${profileId}`, "", (value) =>
    typeof value === "string" ? value : "",
  );
}

/** Remember what the subscription headers said, so the home screen can show it. */
function generationPreference(profileId: string): Preference<number | null> {
  return new Preference<number | null>(`vpn4tv_generation_${profileId}`, null, (value) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null,
  );
}

/**
 * Keep the generation the key's download carried (x-vpn4tv-gen, generation.ts);
 * none (a key of another service, or our server with the signal off) forgets
 * it, and the key takes no part.
 */
export function rememberGeneration(profileId: string, headers: Headers): void {
  generationPreference(profileId).set(generationOfHeader(headers.get("x-vpn4tv-gen")));
}

export function knownGeneration(profileId: string): number | null {
  return generationPreference(profileId).get();
}

export function rememberSubscriptionInfo(profileId: string, headers: Headers): void {
  const info = parseUserInfo(headers.get("subscription-userinfo"));
  if (info === undefined) {
    return;
  }
  userInfoPreference(profileId).set(JSON.stringify(info));
}

export function subscriptionInfo(profileId: string): SubscriptionUserInfo | null {
  const stored = userInfoPreference(profileId).get();
  if (stored.length === 0) {
    return null;
  }
  try {
    return JSON.parse(stored) as SubscriptionUserInfo;
  } catch {
    return null;
  }
}

export function forgetSubscriptionInfo(profileId: string): void {
  userInfoPreference(profileId).set(null);
  ruDirectPreference(profileId).set(null);
}
