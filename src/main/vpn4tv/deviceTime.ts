// VPN4TV: the computer's clock while the VPN is on. As DeviceTime.kt on Android.
//
// A computer whose clock came up wrong (a dead battery after a power cut) sets
// it over the network, and with a VPN that starts by itself the request went
// into the tunnel, where by such a clock it could not be answered: a server that
// carries TCP only (naive) refuses UDP, and for any other the time server's name
// was asked over DoH through the tunnel, whose certificate is "not yet valid".
// So the clock stayed wrong and nothing opened until the VPN was switched off
// (a TV, support report HMFVY8, 2026-12-30).
//
// Hence in every profile the time requests go past the tunnel, and so do the
// lookups of the names they go to. Nothing in them is the user's: the provider
// sees that a machine sets its clock, as it does without the VPN.

import { ntpDirectRule } from "./generator";
import { type Json, asObject, parseJsonObject, str } from "./support";

/** What Windows, macOS, Linux distributions and Google's time ask by default. */
const NAMES = ["time.windows.com", "time.apple.com", "ntp.ubuntu.com", "time.google.com", "time.cloudflare.com", "time.nist.gov"];
/** pool.ntp.org with every zone and vendor of it. */
const SUFFIXES = ["ntp.org"];

/**
 * The config with NTP (UDP 123) sent direct, ahead of any rule that sends UDP
 * elsewhere, refuses it or resolves its names through the tunnel, and the names
 * of time servers asked of dns-direct, ahead of FakeDNS. A config without
 * "direct" and dns-direct (a foreign one, imported as is) comes back unchanged.
 */
export function timePastTunnel(configContent: string): string {
  const root = parseJsonObject(configContent);
  const dns = root === null ? null : asObject(root.dns);
  const route = root === null ? null : asObject(root.route);
  if (root === null || dns === null || route === null || !has(root.outbounds, "direct") || !has(dns.servers, "dns-direct")) {
    return configContent;
  }
  const routeRules = Array.isArray(route.rules) ? (route.rules as unknown[]) : [];
  const time = JSON.stringify(ntpDirectRule());
  const timed = routeRules.some((entry) => JSON.stringify(entry) === time)
    ? routeRules
    : // Right after the sniff and hijack-dns that open the list.
      insertBefore(routeRules, (rule) => !["sniff", "hijack-dns"].includes(str(rule, "action")), ntpDirectRule());
  const dnsRules = Array.isArray(dns.rules) ? (dns.rules as unknown[]) : [];
  const updated: Json = {
    ...root,
    dns: {
      ...dns,
      // Behind the pinned names of the proxies, ahead of everything that answers apps.
      rules: insertBefore(dnsRules, (rule) => str(rule, "server") !== "dns-hosts", {
        domain: NAMES,
        domain_suffix: SUFFIXES,
        server: "dns-direct",
      }),
    },
    route: { ...route, rules: timed },
  };
  return JSON.stringify(updated, null, 2);
}

function has(list: unknown, tag: string): boolean {
  return Array.isArray(list) && list.some((entry) => str(asObject(entry), "tag") === tag);
}

/** rule put ahead of the first entry that matches, or last. */
function insertBefore(rules: unknown[], matches: (rule: Json) => boolean, rule: Json): unknown[] {
  const found = rules.findIndex((entry) => matches(asObject(entry) ?? {}));
  const at = found < 0 ? rules.length : found;
  return [...rules.slice(0, at), rule, ...rules.slice(at)];
}
