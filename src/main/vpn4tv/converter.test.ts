// VPN4TV converter tests. Run with:  node --test out-test/**/*.test.js
// (see scripts/test-converter.sh — the repo's Node/pnpm toolchain is not needed).

import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateSync } from "node:zlib";

import { BRIDGE_CONFIG_KEY, BRIDGE_PORTS, NoProxiesError, carriesNoUdp, generateConfig } from "./generator";
import { stripTunIPv6 } from "./ipv6";
import { decodeVpn4tvLink, parseSubscription, resetLastDns } from "./parser";

function parseGenerated(proxies: Parameters<typeof generateConfig>[0]): Record<string, any> {
  return JSON.parse(generateConfig(proxies));
}

test("vless reality URI becomes a native sing-box outbound", () => {
  const uri =
    "vless://11111111-2222-3333-4444-555555555555@example.com:443" +
    "?security=reality&sni=www.apple.com&fp=chrome&pbk=AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE&sid=ab12&flow=xtls-rprx-vision&type=tcp#Server%20A";
  const [proxy] = parseSubscription(uri);
  assert.equal(proxy.tag, "Server A");
  assert.equal(proxy.server, "example.com");
  assert.equal(proxy.serverPort, 443);
  assert.equal(proxy.outbound.type, "vless");
  assert.equal(proxy.outbound.flow, "xtls-rprx-vision");
  const tls = proxy.outbound.tls as Record<string, any>;
  assert.equal(tls.server_name, "www.apple.com");
  assert.equal(tls.reality.public_key, "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE");
  assert.equal(tls.utls.fingerprint, "chrome");
  assert.equal(proxy.xrayOutbound, undefined, "reality/tcp must not need the xray bridge");
});

test("Xray's udp443 Vision is plain Vision for the core, the xray bridge keeps it", () => {
  // Support chat 2026-11-17: another service's key failed with «unsupported flow: xtls-rprx-vision-udp443».
  const uri =
    "vless://11111111-2222-3333-4444-555555555555@example.com:443" +
    "?security=reality&sni=www.apple.com&fp=chrome&pbk=AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE&sid=ab12&flow=xtls-rprx-vision-udp443&type=tcp#Z";
  const [proxy] = parseSubscription(uri);
  assert.equal(proxy.outbound.flow, "xtls-rprx-vision");
});

test("vless xhttp goes through the xray bridge", () => {
  const uri =
    "vless://11111111-2222-3333-4444-555555555555@example.com:8443" +
    "?security=tls&sni=cdn.example.com&type=xhttp&path=%2Fdl&mode=packet-up#XH";
  const [proxy] = parseSubscription(uri);
  assert.ok(proxy.xrayOutbound, "xhttp is not a native sing-box transport");
  const stream = proxy.xrayOutbound!.streamSettings as Record<string, any>;
  assert.equal(stream.network, "xhttp");
  assert.equal(stream.xhttpSettings.path, "/dl");
  assert.equal(stream.xhttpSettings.mode, "packet-up");

  const config = parseGenerated([proxy]);
  const outbound = (config.outbounds as any[]).find((entry) => entry.tag === "XH");
  assert.equal(outbound.type, "vless", "the bridge is reached over loopback VLESS, UDP as XUDP");
  assert.equal(outbound.packet_encoding, "xudp");
  assert.equal(outbound.network, undefined, "no network limit: the bridge carries UDP");
  assert.equal(outbound.server, BRIDGE_PORTS.socksHost);
  assert.equal(outbound.server_port, BRIDGE_PORTS.base);
  assert.ok(config[BRIDGE_CONFIG_KEY].xray, "bridge config must travel with the profile");
  const inbound = config[BRIDGE_CONFIG_KEY].xray.inbounds[0];
  assert.equal(inbound.port, BRIDGE_PORTS.base);
  assert.equal(inbound.protocol, "vless");
  assert.deepEqual(inbound.settings.clients, [{ id: outbound.uuid }], "one client id on both sides");
  assert.match(outbound.uuid, /^[0-9a-f-]{36}$/);
  assert.equal(config.route.rules.some((rule: any) => rule.network === "udp"), false, "UDP goes through the bridge");
});

test("trusttunnel: the link goes to the bridge whole", () => {
  const link = "tt://?AAEBAQtiZWxsLmE0ZS5hcgULdnBuNHR2LXRlc3QGGGNkNzY1OWFmM2QzM2I3NDllMjIwYTcyOAIQYmVsbC5hNGUuYXI6ODQ0MwwOVlBONFRWIFRUIHRlc3Q";
  const [proxy] = parseSubscription(link);
  assert.equal(proxy.type, "trusttunnel");
  assert.equal(proxy.ttUrl, link);
  const config = parseGenerated([proxy]);
  const outbound = (config.outbounds as any[]).find((entry) => entry.tag === proxy.tag);
  assert.equal(outbound.type, "socks");
  assert.equal(outbound.network, "tcp", "the client's UDP relay would take any local process");
  assert.equal(outbound.server_port, BRIDGE_PORTS.base + BRIDGE_PORTS.trusttunnelOffset);
  assert.equal(config[BRIDGE_CONFIG_KEY].trusttunnel.endpoints[0].url, link);
  // No proxy carries UDP: refused last, the clock sync direct just ahead of it.
  const rules = config.route.rules as any[];
  assert.deepEqual(rules.at(-1), { network: "udp", action: "reject" });
  assert.deepEqual(rules.at(-2), { network: "udp", port: 123, action: "route", outbound: "direct" });
  assert.equal(rules.some((rule) => rule.network === "udp" && rule.outbound === "direct" && rule.port === undefined), false);
  assert.equal(parseSubscription("tt://?not base64!").length, 0);
});

test("trusttunnel: a label after '#' names the server and stays out of the link", () => {
  const payload = "AAEBAQtiZWxsLmE0ZS5hcgULdnBuNHR2LXRlc3QGGGNkNzY1OWFmM2QzM2I3NDllMjIwYTcyOAIQYmVsbC5hNGUuYXI6ODQ0MwwOVlBONFRWIFRUIHRlc3Q";
  const fingerprint = `TrustTunnel ${payload.slice(-6)}`;
  const [labelled] = parseSubscription(`tt://?${payload}#US10T%20%C2%B7%20960663`);
  assert.equal(labelled.tag, "US10T · 960663");
  assert.equal(labelled.ttUrl, `tt://?${payload}`);
  const [bare] = parseSubscription(`tt://?${payload}`);
  assert.equal(bare.tag, fingerprint);
  assert.equal(bare.ttUrl, `tt://?${payload}`);
  const [empty] = parseSubscription(`tt://?${payload}#`);
  assert.equal(empty.tag, fingerprint);
  const [broken] = parseSubscription(`tt://?${payload}#US10T%ZZ`);
  assert.equal(broken.tag, fingerprint);
  const [noQuestionMark] = parseSubscription(`tt://${payload}#DE11T`);
  assert.equal(noQuestionMark.tag, "DE11T");
  assert.equal(noQuestionMark.ttUrl, `tt://?${payload}`);
  assert.equal(parseSubscription(`tt://?Ab Cd${payload}#US10T`).length, 0);
});

test("olcrtc: removed, a link is not a server and the servers next to it stay", () => {
  const key = "0123456789abcdef".repeat(4);
  const link = `olcrtc://jitsi?datachannel@https://meet.example.org/room-42#${key}$RU%20/%20whitelist`;
  assert.equal(parseSubscription(link).length, 0);
  const proxies = parseSubscription(`${link}\ntrojan://fake-password@fi.example.net:443?security=tls&sni=fi.example.net&type=tcp#FI`);
  assert.deepEqual(proxies.map((proxy) => proxy.tag), ["FI"]);
  assert.equal(parseGenerated(proxies)[BRIDGE_CONFIG_KEY]?.olcrtc, undefined);
});

test("shadowsocks: plain is native, prefixed goes to the outline bridge", () => {
  const userInfo = Buffer.from("aes-256-gcm:secret", "utf8").toString("base64");
  const [plain] = parseSubscription(`ss://${userInfo}@1.2.3.4:8388#Plain`);
  assert.equal(plain.outbound.type, "shadowsocks");
  assert.equal(plain.outbound.method, "aes-256-gcm");
  assert.equal(plain.outlineUrl, undefined);

  const [outline] = parseSubscription(`ss://${userInfo}@1.2.3.4:8388?prefix=%16%03%01#Outline`);
  assert.ok(outline.outlineUrl, "a SIP002 prefix requires the outline bridge");
  const config = parseGenerated([outline]);
  const outbound = (config.outbounds as any[]).find((entry) => entry.tag === "Outline");
  assert.equal(outbound.server_port, BRIDGE_PORTS.base + BRIDGE_PORTS.outlineOffset);
  assert.deepEqual(outbound.udp_over_tcp, { enabled: true, version: 2 }, "UDP rides inside the TCP connection");
  assert.equal(outbound.network, undefined);
  assert.equal(config.dns.servers[0].detour, "select", "DNS goes through the tunnel, bridges too");
  assert.equal(
    config[BRIDGE_CONFIG_KEY].outline.endpoints[0].port,
    BRIDGE_PORTS.base + BRIDGE_PORTS.outlineOffset,
  );
});

test("vmess base64 payload", () => {
  const payload = Buffer.from(
    JSON.stringify({
      v: "2",
      ps: "VM",
      add: "vm.example.com",
      port: "443",
      id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      aid: "0",
      net: "ws",
      path: "/ws",
      host: "vm.example.com",
      tls: "tls",
    }),
    "utf8",
  ).toString("base64");
  const [proxy] = parseSubscription(`vmess://${payload}`);
  assert.equal(proxy.tag, "VM");
  assert.equal(proxy.outbound.type, "vmess");
  assert.equal((proxy.outbound.transport as any).type, "ws");
  assert.equal((proxy.outbound.transport as any).path, "/ws");
  assert.equal((proxy.outbound.tls as any).server_name, "vm.example.com");
});

test("hysteria2 and trojan", () => {
  const [hy] = parseSubscription("hy2://pass@h2.example.com:443?sni=h2.example.com&obfs=salamander&obfs-password=x#H2");
  assert.equal(hy.outbound.type, "hysteria2");
  assert.equal((hy.outbound.obfs as any).type, "salamander");

  const [trojan] = parseSubscription("trojan://pw@tj.example.com:443?sni=tj.example.com&type=ws&path=/t#TJ");
  assert.equal(trojan.outbound.type, "trojan");
  assert.equal((trojan.outbound.transport as any).path, "/t");
});

test("hysteria2: one port is server_port, no port is 443", () => {
  const [single] = parseSubscription("hysteria2://pass@hy.example.com:8443/?sni=example.com#S");
  assert.equal(single.server, "hy.example.com");
  assert.equal(single.serverPort, 8443);
  assert.deepEqual(single.outbound, {
    type: "hysteria2",
    tag: "S",
    server: "hy.example.com",
    server_port: 8443,
    password: "pass",
    tls: { enabled: true, server_name: "example.com" },
  });

  const [none] = parseSubscription("hysteria2://pass@hy.example.com/?sni=example.com#N");
  assert.equal(none.server, "hy.example.com");
  assert.equal(none.outbound.server_port, 443);
  assert.equal(none.outbound.server_ports, undefined);
  assert.equal(none.outbound.hop_interval, undefined);
});

test("hysteria2: a port list in the link is port hopping", () => {
  // The backend's hy2-only key, in the form its own health check dials.
  const id = "0192f0e0-aaaa-7bbb-8ccc-123456789abc";
  const [backend] = parseSubscription(
    `hysteria2://${id}@hy.example.net:8443,9443,20000-40000/?sni=example.net&insecure=0#HY123_7`,
  );
  assert.equal(backend.tag, "HY123_7");
  assert.equal(backend.server, "hy.example.net");
  assert.deepEqual(backend.outbound, {
    type: "hysteria2",
    tag: "HY123_7",
    server: "hy.example.net",
    server_ports: ["8443:8443", "9443:9443", "20000:40000"],
    hop_interval: "30s",
    password: id,
    tls: { enabled: true, server_name: "example.net" },
  });

  // A range alone is hopping too; the other parameters are untouched.
  const [range] = parseSubscription(
    "hy2://pass@203.0.113.7:20000-40000?sni=example.com&insecure=1&obfs=salamander&obfs-password=x#R",
  );
  assert.equal(range.outbound.server, "203.0.113.7");
  assert.deepEqual(range.outbound.server_ports, ["20000:40000"]);
  assert.equal(range.outbound.server_port, undefined);
  assert.deepEqual(range.outbound.tls, { enabled: true, server_name: "example.com", insecure: true });
  assert.deepEqual(range.outbound.obfs, { type: "salamander", password: "x" });

  // Bracketed IPv6 keeps its host; the entries keep their order.
  const [v6] = parseSubscription("hysteria2://pass@[2001:db8::1]:9443,5000-6000,8443/?sni=example.com#V6");
  assert.equal(v6.server, "2001:db8::1");
  assert.equal(v6.outbound.server, "2001:db8::1");
  assert.deepEqual(v6.outbound.server_ports, ["9443:9443", "5000:6000", "8443:8443"]);
  assert.equal(v6.outbound.hop_interval, "30s");

  // The profile carries it to the core as is.
  const config = parseGenerated([backend]);
  const outbound = (config.outbounds as any[]).find((entry) => entry.tag === "HY123_7");
  assert.deepEqual(outbound.server_ports, ["8443:8443", "9443:9443", "20000:40000"]);
  assert.equal(outbound.server_port, undefined);
});

test("hysteria2: a broken port list falls back to 443", () => {
  for (const ports of ["8443,", "8443,,9443", "8443,abc", "8443-", "40000-20000", "0", "65536", "8443-70000"]) {
    const [proxy] = parseSubscription(`hysteria2://pass@hy.example.com:${ports}/?sni=example.com#B`);
    assert.equal(proxy.server, "hy.example.com", ports);
    assert.equal(proxy.outbound.server_port, 443, ports);
    assert.equal(proxy.outbound.server_ports, undefined, ports);
    assert.equal(proxy.outbound.hop_interval, undefined, ports);
  }
});

test("wg:// URI becomes an AmneziaWG INI on the wireproxy bridge", () => {
  const uri =
    "wg://wg.example.com:51820?private_key=PRIV&peer_public_key=PUB&local_address=10.8.0.2%2F32" +
    "&awg_jc=4&fake_packets=10-50&fake_packets_size=20-80#WG";
  const [proxy] = parseSubscription(uri);
  assert.ok(proxy.awgIni);
  assert.match(proxy.awgIni!, /PrivateKey = PRIV/);
  assert.match(proxy.awgIni!, /Jc = 4/);
  assert.match(proxy.awgIni!, /Jmin = 10/);
  assert.match(proxy.awgIni!, /Endpoint = wg\.example\.com:51820/);

  const config = parseGenerated([proxy]);
  const outbound = (config.outbounds as any[]).find((entry) => entry.tag === "WG");
  assert.equal(outbound.server_port, BRIDGE_PORTS.base + BRIDGE_PORTS.wireguardOffset);
  assert.equal(outbound.domain_strategy, "ipv4_only");
  assert.deepEqual(outbound.udp_over_tcp, { enabled: true, version: 2 });
  assert.equal(config.route.rules.some((rule: any) => rule.network === "udp"), false, "AmneziaWG carries UDP");
  assert.ok(config[BRIDGE_CONFIG_KEY].wireproxy.endpoints[0].ini.includes("PrivateKey"));
  assert.equal(config.dns.strategy, "ipv4_only", "an all-TCP-bridged profile resolves v4 only");
});

test("base64-wrapped subscription with several lines", () => {
  const userInfo = Buffer.from("aes-256-gcm:secret", "utf8").toString("base64");
  const lines = [
    "vless://11111111-2222-3333-4444-555555555555@a.example.com:443?security=tls&sni=a#A",
    `ss://${userInfo}@1.2.3.4:8388#B`,
  ].join("\n");
  const proxies = parseSubscription(Buffer.from(lines, "utf8").toString("base64"));
  assert.equal(proxies.length, 2);
  assert.deepEqual(
    proxies.map((proxy) => proxy.tag),
    ["A", "B"],
  );
});

test("native sing-box config passes through untouched", () => {
  const singbox = {
    inbounds: [{ type: "tun", tag: "tun-in" }],
    outbounds: [{ type: "direct", tag: "direct" }],
  };
  const proxies = parseSubscription(JSON.stringify(singbox));
  assert.equal(proxies.length, 1);
  assert.deepEqual(JSON.parse(generateConfig(proxies)), singbox);
});

test("xray JSON subscription: native transports inline, DNS captured", () => {
  resetLastDns();
  const xray = {
    dns: { servers: ["https+local://dns.google/dns-query", "1.0.0.1"] },
    outbounds: [
      {
        tag: "X1",
        protocol: "vless",
        settings: { vnext: [{ address: "x.example.com", port: 443, users: [{ id: "uuid-1", flow: "" }] }] },
        streamSettings: {
          network: "ws",
          security: "tls",
          tlsSettings: { serverName: "x.example.com", fingerprint: "chrome" },
          wsSettings: { path: "/ws", headers: { Host: "x.example.com" } },
        },
      },
    ],
  };
  const proxies = parseSubscription(JSON.stringify(xray));
  assert.equal(proxies.length, 1);
  assert.equal(proxies[0].outbound.type, "vless");
  assert.equal((proxies[0].outbound.transport as any).path, "/ws");

  const config = parseGenerated(proxies);
  const dnsServers = config.dns.servers as any[];
  assert.equal(dnsServers[0].server, "dns.google", "remote DNS from the subscription");
  assert.equal(dnsServers[1].server, "1.0.0.1", "direct DNS from the subscription");
});

test("AmneziaVPN vpn:// payload (zlib) yields the embedded wg config", () => {
  const inner = {
    description: "Amnezia RU",
    dns1: "9.9.9.9",
    dns2: "149.112.112.112",
    containers: [
      {
        awg: {
          last_config: JSON.stringify({
            config:
              "[Interface]\nPrivateKey = PRIV\nAddress = 10.8.1.2/32\nDNS = $PRIMARY_DNS, $SECONDARY_DNS\n\n[Peer]\nPublicKey = PUB\nAllowedIPs = 0.0.0.0/0\nEndpoint = amnezia.example.com:35000\n",
          }),
        },
      },
    ],
  };
  const compressed = deflateSync(Buffer.from(JSON.stringify(inner), "utf8"));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(Buffer.byteLength(JSON.stringify(inner)), 0);
  const payload = Buffer.concat([length, compressed]).toString("base64url");

  const proxies = parseSubscription(`vpn://${payload}`);
  assert.equal(proxies.length, 1);
  assert.equal(proxies[0].tag, "Amnezia RU");
  assert.match(proxies[0].awgIni!, /Endpoint = amnezia\.example\.com:35000/);
  assert.match(proxies[0].awgIni!, /DNS = 9\.9\.9\.9, 149\.112\.112\.112/, "DNS placeholders are substituted");
});

test("duplicate tags are made unique", () => {
  const uri = (name: string) =>
    `vless://11111111-2222-3333-4444-555555555555@a.example.com:443?security=tls&sni=a#${name}`;
  const proxies = parseSubscription([uri("Same"), uri("Same"), uri("Same")].join("\n"));
  const config = parseGenerated(proxies);
  const tags = (config.outbounds as any[])
    .filter((entry) => entry.type === "vless")
    .map((entry) => entry.tag);
  assert.deepEqual(tags, ["Same", "Same_2", "Same_3"]);
});

test("generated profile shape: selector, urltest, route and fakeip", () => {
  const [proxy] = parseSubscription(
    "vless://11111111-2222-3333-4444-555555555555@a.example.com:443?security=tls&sni=a#A",
  );
  const config = parseGenerated([proxy]);
  const outbounds = config.outbounds as any[];
  assert.equal(outbounds[0].type, "urltest");
  assert.equal(outbounds[1].type, "selector");
  assert.deepEqual(outbounds[1].outbounds, ["auto", "A"]);
  assert.equal(config.route.final, "select");
  assert.deepEqual(config.route.default_domain_resolver, { server: "dns-direct" });
  assert.equal(config.experimental.cache_file.store_fakeip, true);
  assert.equal(config[BRIDGE_CONFIG_KEY], undefined, "no bridges → no private key in the profile");
});

test("the server choice survives a restart, and LAN stays off the tunnel", () => {
  const [proxy] = parseSubscription(
    "vless://11111111-2222-3333-4444-555555555555@a.example.com:443?security=tls&sni=a#A",
  );
  // Defaults: the cache file remembers the selection even with FakeDNS off.
  const plain = JSON.parse(generateConfig([proxy], { fakeDns: false }));
  // The selector persists its choice as soon as the cache file exists.
  assert.equal(plain.experimental.cache_file.enabled, true);
  assert.equal(plain.experimental.cache_file.store_selected, undefined);
  assert.equal(plain.experimental.cache_file.store_fakeip, undefined);
  const privateRule = (plain.route.rules as any[]).find((rule) => rule.ip_is_private === true);
  assert.deepEqual(privateRule, { ip_is_private: true, outbound: "direct" });
  // …and the sniff/hijack rules still come first.
  assert.equal(plain.route.rules[0].action, "sniff");
  assert.equal(plain.route.rules[1].action, "hijack-dns");

  const noBypass = JSON.parse(generateConfig([proxy], { lanBypass: false }));
  assert.equal(
    (noBypass.route.rules as any[]).some((rule) => rule.ip_is_private === true),
    false,
  );
});

test("split tunnelling by application", () => {
  const [proxy] = parseSubscription(
    "vless://11111111-2222-3333-4444-555555555555@a.example.com:443?security=tls&sni=a#A",
  );
  const apps = ["chrome.exe", "Telegram"];

  // Exclude: the listed applications go direct, everything else is proxied.
  const exclude = JSON.parse(
    generateConfig([proxy], { perApp: { mode: "exclude", apps } }),
  );
  assert.deepEqual(
    (exclude.route.rules as any[]).find((rule) => rule.process_name !== undefined),
    { process_name: apps, outbound: "direct" },
  );
  assert.equal(exclude.route.final, "select");

  // Include: only the listed applications are proxied, so the default flips.
  const include = JSON.parse(
    generateConfig([proxy], { perApp: { mode: "include", apps } }),
  );
  assert.deepEqual(
    (include.route.rules as any[]).find((rule) => rule.process_name !== undefined),
    { process_name: apps, outbound: "select" },
  );
  assert.equal(include.route.final, "direct");

  // An empty list must not flip the default and strand the user offline.
  const empty = JSON.parse(generateConfig([proxy], { perApp: { mode: "include", apps: [] } }));
  assert.equal(empty.route.final, "select");
  assert.equal(
    (empty.route.rules as any[]).some((rule) => rule.process_name !== undefined),
    false,
  );
});

test("vpn4tv:// links unwrap to whatever they carry", () => {
  const keys =
    "vless://11111111-2222-3333-4444-555555555555@a.example.com:443?security=tls&sni=a#A\n" +
    "vless://11111111-2222-3333-4444-555555555555@b.example.com:443?security=tls&sni=b#B";
  const wrap = (payload: string) =>
    "vpn4tv://" + Buffer.from(payload).toString("base64url");

  // Server links inside are parsed exactly as if they had been pasted.
  const proxies = parseSubscription(wrap(keys));
  assert.deepEqual(proxies.map((proxy) => proxy.tag), ["A", "B"]);

  // base64url: "-" and "_" must survive, and a #name is not part of the payload.
  assert.equal(decodeVpn4tvLink(wrap("https://example.com/sub?a=1") + "#My%20VPN"),
    "https://example.com/sub?a=1");

  // A subscription URL comes back intact, so the caller can keep it remote.
  assert.equal(decodeVpn4tvLink(wrap("https://example.com/sub")), "https://example.com/sub");

  // Not ours, or undecodable, or decodes to noise → null, so callers fall through.
  assert.equal(decodeVpn4tvLink("vless://x@y:443#Z"), null);
  assert.equal(decodeVpn4tvLink("vpn4tv://"), null);
  assert.equal(decodeVpn4tvLink("vpn4tv://" + Buffer.from("hello").toString("base64")), null);
});

test("ssconf:// is carried into the profile, not resolved at import", () => {
  const proxies = parseSubscription("ssconf://keys.example.com/abc123#Outline");
  assert.equal(proxies.length, 1);
  assert.equal(proxies[0].outlineDynamicUrl, "https://keys.example.com/abc123");
  assert.equal(proxies[0].tag, "Outline");
  // No static key is invented — that is the client's job at connect time.
  assert.equal(proxies[0].outlineUrl, undefined);

  const config = JSON.parse(generateConfig(proxies));
  const endpoints = config[BRIDGE_CONFIG_KEY].outline.endpoints as any[];
  assert.equal(endpoints.length, 1);
  assert.equal(endpoints[0].dynamicUrl, "https://keys.example.com/abc123");
  // The outbound still points at the bridge, so routing works before the fetch.
  const outbound = (config.outbounds as any[]).find((o) => o.tag === "Outline");
  assert.equal(outbound.type, "socks");
});

test("a machine without IPv6 gets an IPv4-only tunnel", () => {
  const [proxy] = parseSubscription(
    "vless://11111111-2222-3333-4444-555555555555@a.example.com:443?security=tls&sni=a#A",
  );
  const profile = generateConfig([proxy]);
  const before = JSON.parse(profile);
  assert.equal((before.inbounds[0].address as string[]).length, 2, "profile is dual-stack to begin with");

  const stripped = JSON.parse(stripTunIPv6(profile));
  assert.deepEqual(stripped.inbounds[0].address, ["172.19.0.1/30"]);
  // The fake-IP pool must not hand out AAAA answers either.
  const fakeip = (stripped.dns.servers as any[]).find((s) => s.type === "fakeip");
  if (fakeip !== undefined) {
    assert.equal(fakeip.inet6_range, undefined);
    assert.ok(fakeip.inet4_range, "the IPv4 pool stays");
  }
  // Everything else is left alone.
  assert.equal(stripped.inbounds[0].auto_route, before.inbounds[0].auto_route);
  assert.deepEqual(stripped.outbounds, before.outbounds);

  // Nothing to strip → the exact same string back, so this is safe every start.
  assert.equal(stripTunIPv6(stripTunIPv6(profile)), stripTunIPv6(profile));
  assert.equal(stripTunIPv6("not json"), "not json");
});

test("xhttp carries the provider's extra settings through to xray", () => {
  const extra = encodeURIComponent(JSON.stringify({ xmux: { maxConnections: 1, cMaxReuseTimes: 0 } }));
  const proxies = parseSubscription(
    "vless://11111111-2222-3333-4444-555555555555@a.example.com:443" +
      `?encryption=none&type=xhttp&path=%2Fabc&mode=stream-one&extra=${extra}` +
      "&security=tls&sni=a.example.com&fp=chrome#X",
  );
  assert.equal(proxies.length, 1);
  const settings = (proxies[0].xrayOutbound as any).streamSettings.xhttpSettings;
  assert.equal(settings.path, "/abc");
  assert.equal(settings.mode, "stream-one");
  // xray-core unmarshals `extra` itself, so it travels as an object, untouched.
  assert.deepEqual(settings.extra, { xmux: { maxConnections: 1, cMaxReuseTimes: 0 } });

  // Malformed extra must not cost the user the whole server.
  const broken = parseSubscription(
    "vless://11111111-2222-3333-4444-555555555555@a.example.com:443" +
      "?encryption=none&type=xhttp&path=%2Fabc&extra=not-json&security=tls&sni=a#X",
  );
  assert.equal(broken.length, 1);
  assert.equal((broken[0].xrayOutbound as any).streamSettings.xhttpSettings.extra, undefined);
});

test("empty input is rejected", () => {
  assert.throws(() => generateConfig([]), NoProxiesError);
  assert.deepEqual(parseSubscription("   \n # comment\n"), []);
});

test("a proxy without UDP is one that cannot carry it, not a group (naive: dns-remote over TCP)", () => {
  const ob = (type: string, extra: Record<string, unknown> = {}) => ({ type, ...extra });
  assert.equal(carriesNoUdp(ob("naive")), true);
  assert.equal(carriesNoUdp(ob("naive", { udp_over_tcp: { enabled: true } })), false);
  assert.equal(carriesNoUdp(ob("http")), true);
  assert.equal(carriesNoUdp(ob("socks", { network: "tcp" })), true);
  for (const type of ["vless", "hysteria2", "trojan", "shadowsocks", "socks"]) assert.equal(carriesNoUdp(ob(type)), false, type);
  for (const type of ["selector", "urltest", "direct", "block", "dns"]) assert.equal(carriesNoUdp(ob(type)), false, type);
});

// ---- REALITY keys the core cannot take (Android report 3UAWQN, 2026-12-25) ----

const REALITY_KEY = "Xj9-3kQw7Z_aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV";
const realityLink = (pbk: string, sid = "0123abcd", name = "Server"): string =>
  `vless://11111111-2222-3333-4444-555555555555@192.0.2.10:443?security=reality&sni=example.com&fp=chrome&pbk=${pbk}&sid=${sid}&type=tcp#${name}`;

test("a REALITY key of 32 bytes with a hex short id is taken, anything else is not", async () => {
  const { usableRealityKey } = await import("./parser");
  assert.equal(REALITY_KEY.length, 43);
  assert.equal(usableRealityKey(REALITY_KEY, "0123abcd"), true);
  assert.equal(usableRealityKey(REALITY_KEY, ""), true);
  assert.equal(usableRealityKey("", ""), false);
  assert.equal(usableRealityKey(REALITY_KEY.slice(0, 42), ""), false);
  assert.equal(usableRealityKey(`${REALITY_KEY}A`, ""), false);
  assert.equal(usableRealityKey(REALITY_KEY.replace("-", "+"), ""), false);
  assert.equal(usableRealityKey(REALITY_KEY, "abc"), false);
  assert.equal(usableRealityKey(REALITY_KEY, "0123456789abcdef01"), false);
});

test("one entry with an empty REALITY key leaves the rest of a subscription", () => {
  resetLastDns();
  const servers = parseSubscription(
    [realityLink(REALITY_KEY), realityLink("", "0123abcd", "Placeholder"), realityLink(REALITY_KEY, "", "Third")].join("\n"),
  );
  assert.deepEqual(servers.map((server) => server.tag), ["Server", "Third"]);
});

const xrayConfig = (network: "xhttp" | "tcp", keys: Record<string, string>, tag = "Server") => ({
  tag,
  protocol: "vless",
  settings: {
    vnext: [
      { address: "192.0.2.10", port: 443, users: [{ id: "11111111-2222-3333-4444-555555555555", encryption: "none" }] },
    ],
  },
  streamSettings: {
    network,
    security: "reality",
    realitySettings: { serverName: "example.com", fingerprint: "chrome", shortId: "ab12", ...keys },
    ...(network === "xhttp" ? { xhttpSettings: { path: "/" } } : {}),
  },
});

test("Xray's newer name for the REALITY key, «password», is read as Xray reads it", () => {
  // The filter knew "publicKey" only and dropped working servers of other providers' Xray configs (Android 5.8.6).
  resetLastDns();
  const parse = (...outbounds: unknown[]) => parseSubscription(JSON.stringify({ outbounds }));
  const other = `A${REALITY_KEY.slice(1)}`;

  const [bridged] = parse(xrayConfig("xhttp", { password: REALITY_KEY }));
  assert.equal(bridged?.tag, "Server");
  assert.ok(bridged.xrayOutbound, "an xhttp server goes to the Xray bridge as it was written");

  const key = (servers: ReturnType<typeof parse>): unknown =>
    (servers[0]?.outbound as { tls?: { reality?: { public_key?: string } } })?.tls?.reality?.public_key;
  assert.equal(key(parse(xrayConfig("tcp", { password: REALITY_KEY }))), REALITY_KEY);
  assert.equal(key(parse(xrayConfig("tcp", { publicKey: REALITY_KEY }))), REALITY_KEY);
  assert.equal(key(parse(xrayConfig("tcp", { publicKey: other, password: REALITY_KEY }))), REALITY_KEY, "password wins, as in Xray");
  assert.equal(key(parse(xrayConfig("tcp", { publicKey: REALITY_KEY, password: "" }))), REALITY_KEY);

  // Still dropped: neither name has a key, or the one that wins is no key.
  assert.deepEqual(parse(xrayConfig("xhttp", {}, "None"), xrayConfig("xhttp", { publicKey: REALITY_KEY, password: "short" }, "Bad")), []);
});

test("an xhttp entry with REALITY and no settings for it is dropped, however the word is written", () => {
  resetLastDns();
  const without = xrayConfig("xhttp", { publicKey: REALITY_KEY }, "Without");
  delete (without.streamSettings as { realitySettings?: unknown }).realitySettings;
  const shouted = xrayConfig("xhttp", { publicKey: "" }, "Shouted");
  shouted.streamSettings.security = "Reality";
  const good = xrayConfig("xhttp", { publicKey: REALITY_KEY }, "Good");
  assert.deepEqual(parseSubscription(JSON.stringify({ outbounds: [without, shouted, good] })).map((s) => s.tag), ["Good"]);
});

test("a stray percent sign in a link costs no key and no server", () => {
  resetLastDns();
  const user = Buffer.from("aes-128-gcm:password").toString("base64");
  const servers = parseSubscription(
    [
      realityLink(REALITY_KEY),
      `ss://${user}@192.0.2.1:8388#50% off`,
      "ssconf://example.com/key#100%",
      "naive+https://user:p%zz+@example.com:443#Naive",
    ].join("\n"),
  );
  assert.deepEqual(servers.map((server) => server.tag), ["Server", "50% off", "100%", "Naive"]);
  assert.equal(servers[3].outbound.password, "p%zz+");
});

test("naive carries UDP where its link says the server takes it, and the profile then refuses none", () => {
  const link = (query: string) => `naive+https://user:pass@nl.example.net:443${query}#NL1N`;
  const outbound = (query: string) => parseSubscription(link(query))[0].outbound;
  assert.deepEqual(outbound("?uot=2").udp_over_tcp, { enabled: true, version: 2 });
  assert.deepEqual(outbound("?sni=a.example&uot=1").udp_over_tcp, { enabled: true, version: 1 });
  for (const query of ["", "?sni=a.example", "?uot=0", "?uot=3", "?uot=yes"]) {
    assert.equal("udp_over_tcp" in outbound(query), false, query);
  }
  const refusesUdp = (query: string): boolean =>
    (JSON.parse(generateConfig(parseSubscription(link(query)), {})).route.rules as { network?: string; action?: string }[]).some(
      (rule) => rule.network === "udp" && rule.action === "reject",
    );
  assert.equal(refusesUdp("?uot=2"), false);
  assert.equal(refusesUdp(""), true);
});
