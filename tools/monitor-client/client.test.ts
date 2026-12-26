// VPN4TV: the console client for the monitor's probes. Run with
//   node_modules/.bin/tsx --test tools/monitor-client/client.test.ts
// Keys and hosts below are made up.

import assert from "node:assert/strict";
import { test } from "node:test";

import { applyBridgeAuth } from "../../src/main/vpn4tv/bridgeAuth";
import { BRIDGE_PORTS, generateConfig } from "../../src/main/vpn4tv/generator";
import { parseSubscription } from "../../src/main/vpn4tv/parser";
import { bridgePorts, clientProfile, moveBridgePorts, parseListen, probeProfile } from "./client";

const reality =
  "vless://11111111-2222-3333-4444-555555555501@192.0.2.10:443" +
  "?security=reality&sni=www.example.com&fp=chrome&pbk=AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE&sid=ab12&flow=xtls-rprx-vision&type=tcp#EE1";
const grpc =
  "vless://11111111-2222-3333-4444-555555555502@192.0.2.11:8444" +
  "?security=reality&sni=m.example.com&fp=chrome&pbk=AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE&type=grpc&serviceName=svc#EE1MOBILE";
const xhttp =
  "vless://11111111-2222-3333-4444-555555555511@cdn1.example.com:443" +
  "?security=tls&sni=cdn1.example.com&type=xhttp&path=%2Fdl&mode=packet-up#XH1";
const hysteria = "hysteria2://pass@hy.example.net:443/?sni=example.net&insecure=0#HY1";
const naive = "naive+https://user:pass@n.example.net:443#NV1";
const trustTunnel =
  "tt://?AAEBAQtiZWxsLmE0ZS5hcgULdnBuNHR2LXRlc3QGGGNkNzY1OWFmM2QzM2I3NDllMjIwYTcyOAIQYmVsbC5hNGUuYXI6ODQ0MwwOVlBONFRWIFRUIHRlc3Q#US10T";

const listen = { host: "127.0.0.1", port: 10801 };
const one = (key: string) => {
  const proxies = parseSubscription(key);
  assert.equal(proxies.length, 1, key);
  return proxies[0];
};
const outboundOf = (content: string, tag: string): Record<string, any> =>
  JSON.parse(content).outbounds.find((outbound: any) => outbound.tag === tag);

for (const [name, key] of Object.entries({ reality, grpc, xhttp, hysteria, naive, trustTunnel })) {
  test(`${name}: the server's outbound and the bridge are the generator's, untouched`, () => {
    const proxy = one(key);
    const client = generateConfig([proxy], { fakeDns: false, lanBypass: true, xrayId: "11111111-1111-4111-8111-111111111111" });
    const probe = probeProfile(proxy, listen);
    const config = JSON.parse(probe.content);
    assert.equal(probe.tag, proxy.tag);
    if (name !== "xhttp") {
      // (xhttp's outbound to the bridge carries a client id drawn at every generation.)
      assert.deepEqual(outboundOf(probe.content, probe.tag), outboundOf(client, probe.tag));
    }
    assert.deepEqual(Object.keys(config.vpn4tv ?? {}), Object.keys(JSON.parse(client).vpn4tv ?? {}));

    assert.deepEqual(config.inbounds, [{ type: "mixed", tag: "mixed-in", listen: "127.0.0.1", listen_port: 10801 }]);
    assert.equal(config.route.final, probe.tag);
    assert.deepEqual(
      config.outbounds.map((outbound: any) => outbound.type).filter((type: string) => type === "urltest" || type === "selector"),
      [],
    );
    for (const server of config.dns.servers) {
      assert.ok(server.detour === undefined || server.detour === probe.tag, `dns detour ${server.detour}`);
    }
    // Nothing else of the client's profile is lost.
    const generated = JSON.parse(client);
    assert.deepEqual(config.log, generated.log);
    assert.deepEqual(config.route.rules, generated.route.rules);
    assert.deepEqual(config.route.default_domain_resolver, generated.route.default_domain_resolver);
  });
}

test("the client's profile is the desktop's for one key: TUN, groups, FakeDNS", () => {
  const config = JSON.parse(clientProfile(one(reality)));
  assert.equal(config.inbounds[0].type, "tun");
  assert.deepEqual(config.outbounds.slice(0, 2).map((outbound: any) => outbound.type), ["urltest", "selector"]);
  assert.ok(config.dns.servers.some((server: any) => server.type === "fakeip"));
});

test("bridges move to the ports given, in their configs and in the outbounds aimed at them", () => {
  for (const [key, bridge, base] of [
    [xhttp, "xray", BRIDGE_PORTS.base],
    [trustTunnel, "trusttunnel", BRIDGE_PORTS.base + BRIDGE_PORTS.trusttunnelOffset],
  ] as const) {
    const probe = probeProfile(one(key), listen);
    assert.deepEqual(bridgePorts(probe.content), [{ bridge, port: base }]);
    assert.equal(outboundOf(probe.content, probe.tag).server_port, base);

    const moved = moveBridgePorts(probe.content, new Map([[base, 51234]]));
    assert.deepEqual(bridgePorts(moved), [{ bridge, port: 51234 }]);
    assert.equal(outboundOf(moved, probe.tag).server_port, 51234);
    assert.equal(outboundOf(moved, probe.tag).server, BRIDGE_PORTS.socksHost);
    // The bridges' credentials still find the moved endpoint and its outbound.
    const withAuth = JSON.parse(applyBridgeAuth(moved));
    if (bridge === "trusttunnel") {
      assert.ok(withAuth.vpn4tv.trusttunnel.endpoints[0].username);
      assert.equal(outboundOf(JSON.stringify(withAuth), probe.tag).users?.[0]?.username ?? outboundOf(JSON.stringify(withAuth), probe.tag).username, withAuth.vpn4tv.trusttunnel.endpoints[0].username);
    }
  }
});

test("a profile without bridges has no ports to move", () => {
  const probe = probeProfile(one(reality), listen);
  assert.deepEqual(bridgePorts(probe.content), []);
  assert.equal(moveBridgePorts(probe.content, new Map([[42890, 5]])), probe.content);
});

test("--listen", () => {
  assert.deepEqual(parseListen("127.0.0.1:10801"), { host: "127.0.0.1", port: 10801 });
  assert.deepEqual(parseListen("[::1]:1080"), { host: "::1", port: 1080 });
  assert.throws(() => parseListen("10801"));
  assert.throws(() => parseListen("127.0.0.1:0"));
  assert.throws(() => parseListen("127.0.0.1:70000"));
});
