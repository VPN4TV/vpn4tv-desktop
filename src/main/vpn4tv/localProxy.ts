// VPN4TV: a local door in the place of the tunnel, for the programs that are
// told of it: everything else goes as usual. FakeDNS goes too: nothing would
// turn its addresses back into names. As StartSteps.UseProxy on Windows.

import { stripFakeDns } from "./dns";

export const PROXY_PORT = 12334;

type Json = Record<string, unknown>;

export function useLocalProxy(configContent: string): string {
  const root = JSON.parse(configContent) as Json;
  const inbounds = Array.isArray(root.inbounds) ? (root.inbounds as Json[]) : [];
  if (!inbounds.some((inbound) => inbound.type === "tun")) {
    return configContent;
  }
  root.inbounds = [{ type: "mixed", tag: "proxy-in", listen: "127.0.0.1", listen_port: PROXY_PORT }];
  const route = root.route as Json | undefined;
  if (route !== undefined && Array.isArray(route.rules)) {
    // Rules of a tunnel that is not there.
    route.rules = (route.rules as Json[]).filter((rule) => rule.inbound !== "tun-in");
  }
  return stripFakeDns(JSON.stringify(root));
}
