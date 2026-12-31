// VPN4TV: the made-up addresses of FakeDNS outlive the config that gave them
// out: the system's DNS cache keeps an answer for ten minutes, programs keep it
// longer. After a reload to a config without FakeDNS (the setting switched off,
// a key made only of bridges chosen) every such name was dead until it was
// asked anew: the connection to 198.18.0.14 went on to a server that knows no
// such address. As FakeAddresses.kt on Android, where it was found.
//
// So a config that follows one with FakeDNS keeps its "fakeip" server, without
// a rule that would ask it: the core still turns an address given out before
// into its name, which the cache file remembers. Nothing else changes. The
// server is taken over as it was: with other ranges the core forgets the names.

import { type Json, asObject, parseJsonObject, str } from "./support";

/** How long after the last config with FakeDNS the next one keeps the server. */
export const KEPT_MS = 60 * 60 * 1000;

function objects(value: unknown): Json[] {
  return Array.isArray(value) ? value.map(asObject).filter((entry): entry is Json => entry !== null) : [];
}

/** The "fakeip" server the config's rules send questions to, or null. */
export function serverAsked(configContent: string): Json | null {
  const dns = asObject(parseJsonObject(configContent)?.dns);
  const asked = new Set(objects(dns?.rules).map((rule) => str(rule, "server")));
  return objects(dns?.servers).find((server) => str(server, "type") === "fakeip" && asked.has(str(server, "tag"))) ?? null;
}

export class FakeAddresses {
  private server: Json | null = null;
  private givingOut = false;
  private lastGivenOut = 0;

  /** The config as the core is to get it now; `now` in milliseconds of a clock that only goes on. */
  forStart(configContent: string, now = performance.now()): string {
    if (this.givingOut) {
      this.lastGivenOut = now;
    }
    const asked = serverAsked(configContent);
    this.givingOut = asked !== null;
    if (asked !== null) {
      this.server = asked;
      return configContent;
    }
    return this.server === null || now - this.lastGivenOut > KEPT_MS ? configContent : keepKnown(configContent, this.server);
  }
}

/** Only a config of ours with a tunnel; another provider's stays as it is. */
function keepKnown(configContent: string, known: Json): string {
  const root = parseJsonObject(configContent);
  const dns = asObject(root?.dns);
  if (root === null || dns === null) {
    return configContent;
  }
  const servers = objects(dns.servers);
  const ours = servers.some((server) => str(server, "tag") === "dns-remote");
  const taken = servers.some((server) => str(server, "type") === "fakeip" || str(server, "tag") === str(known, "tag"));
  if (!ours || taken || !objects(root.inbounds).some((inbound) => str(inbound, "type") === "tun")) {
    return configContent;
  }
  const experimental = asObject(root.experimental) ?? {};
  const cacheFile = asObject(experimental.cache_file) ?? {};
  return JSON.stringify(
    {
      ...root,
      dns: { ...dns, servers: [...(dns.servers as unknown[]), known] },
      experimental: { ...experimental, cache_file: { ...cacheFile, enabled: true, store_fakeip: true } },
    },
    null,
    2,
  );
}
