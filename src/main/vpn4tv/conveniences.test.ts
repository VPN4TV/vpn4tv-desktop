import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { isKeyFile, keyFileName, nameOfLink } from "./keyFile";
import { readKeys, writeKeys } from "./keyBackup";
import {
  type KnownNetwork,
  gatewaysOfLinux,
  networkOfMac,
  networksOfLinux,
  networksOfWindows,
} from "./knownNetworks";
import { PROXY_PORT, useLocalProxy } from "./localProxy";
import { clickedLink, isQuiet, ordersIn } from "./orders";
import { decodeVpn4tvLink } from "./parser";
import { others, takingAllLinux, takingAllMac, takingAllWindows } from "./otherVpn";
import { QuietNetworks } from "./quietNetworks";
import { byCountry, serverCountry } from "./serverCountry";

test("another VPN is one that takes everything, and ours is not another", () => {
  const linux = takingAllLinux(
    [
      "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT",
      "eth0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0",
      "tun0\t00000000\t00000000\t0001\t0\t0\t0\t00000080\t0\t0\t0",
      "tun0\t00000080\t00000000\t0001\t0\t0\t0\t00000080\t0\t0\t0",
      "wg0\t0000000A\t00000000\t0001\t0\t0\t0\t000000FF\t0\t0\t0",
      "tun1\t00000000\t00000000\t0001\t0\t0\t0\t00000000\t0\t0\t0",
    ].join("\n"),
  );
  assert.deepEqual(linux, ["eth0", "tun0", "tun0", "tun1"]);
  assert.deepEqual(others("linux", linux, { eth0: ["192.168.1.5"], tun0: ["10.8.0.2"], tun1: ["172.19.0.1"] }), ["tun0"]);
  const mac = takingAllMac(
    "Routing tables\n\nInternet:\nDestination Gateway Flags Netif Expire\ndefault 192.168.1.1 UGScg en0\n0/1 10.8.0.1 UGSc utun4\ndefault link#23 UCSIg bridge100 !\n10 link#9 UCS utun5\n",
  );
  assert.deepEqual(others("darwin", mac, { en0: ["192.168.1.5"], utun4: ["10.8.0.2"] }), ["utun4"]);
  const windows = takingAllWindows(
    "  0.0.0.0          0.0.0.0      192.168.1.1     192.168.1.5     25\r\n  0.0.0.0        128.0.0.0         10.8.0.1        10.8.0.2     15\r\n  10.0.0.0        255.0.0.0         On-link         10.9.0.2     15\r\n",
  );
  assert.deepEqual(
    others("win32", windows, { Ethernet: ["192.168.1.5"], "Work VPN": ["10.8.0.2"], "Other VPN": ["10.9.0.2"], tun0: ["172.19.0.1"] }),
    ["Work VPN"],
  );
});

test("the networks as the systems name them", () => {
  const active = "u-1:802-11-wireless:wlp2s0:Cafe \\: upstairs\nu-2:tun:tun0:tun0\nu-3:802-3-ethernet:eth0:Wired\n";
  const gateways = gatewaysOfLinux(
    [
      "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT",
      "eth0\t00000000\t010BA8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0",
      "wlan1\t00000000\t0101A8C0\t0003\t0\t0\t600\t00000000\t0\t0\t0",
      "tun0\t000013AC\t00000000\t0001\t0\t0\t0\tFCFFFFFF\t0\t0\t0",
    ].join("\n"),
    [
      "IP address       HW type     Flags       HW address            Mask     Device",
      "192.168.11.1     0x1         0x2         00:00:5e:00:53:01     *        eth0",
      "192.168.1.1      0x1         0x0         00:00:00:00:00:00     *        wlan1",
    ].join("\n"),
  );
  assert.deepEqual(gateways, [{ device: "eth0", address: "192.168.11.1", mac: "00:00:5e:00:53:01" }]);
  assert.deepEqual(networksOfLinux(active, gateways), [
    { id: "u-1", name: "Cafe : upstairs" },
    { id: "gateway:00:00:5e:00:53:01", name: "Wired" },
  ]);
  assert.deepEqual(networksOfLinux(active, [])[1], { id: "u-3", name: "Wired" });
  assert.deepEqual(networksOfLinux("u-9:loopback:lo:lo\n", gateways), [
    { id: "gateway:00:00:5e:00:53:01", name: "eth0 · 192.168.11.1" },
  ]);
  assert.deepEqual(networksOfWindows('{"InstanceID":"{A}","Name":"Дом"}'), [{ id: "{A}", name: "Дом" }]);
  assert.deepEqual(networksOfWindows('[{"InstanceID":"{A}","Name":"Дом"},{"InstanceID":"{B}","Name":"sing-tun"}]'), [
    { id: "{A}", name: "Дом" },
  ]);
  assert.deepEqual(
    networksOfWindows(
      JSON.stringify([
        { InstanceID: "{A}", Name: "Home VPN", InterfaceAlias: "Wi-Fi" },
        { InstanceID: "{B}", Name: "Сеть 2", InterfaceAlias: "tun0" },
        { InstanceID: "{C}", Name: "office", InterfaceAlias: "WireGuard office" },
      ]),
    ),
    [{ id: "{A}", name: "Home VPN" }],
  );
  assert.deepEqual(networksOfWindows(""), []);
  assert.deepEqual(networkOfMac("  SSID : Home 5G\n  Security : WPA2"), [{ id: "wifi:Home 5G", name: "Home 5G" }]);
  assert.deepEqual(networkOfMac("  SSID : <redacted>"), []);
});

test("the VPN is off at home and comes back elsewhere", async () => {
  const home: KnownNetwork = { id: "1", name: "Home" };
  const work: KnownNetwork = { id: "2", name: "Work" };
  let now: KnownNetwork[] = [work];
  let quiet: KnownNetwork[] = [];
  let on = true;
  let paused = false;
  const rule = new QuietNetworks({
    quiet: () => quiet,
    now: async () => now,
    runsOrStarts: () => on,
    isThere: () => true,
    connect: async () => void (on = true),
    disconnect: async () => void (on = false),
    paused: () => paused,
    setPaused: (value) => void (paused = value),
    log: () => {},
    changed: () => {},
  });
  now = [home];
  await rule.look();
  assert.equal(on, true, "no rule yet");
  quiet = [home];
  await rule.lookAgain();
  assert.equal(on, false);
  assert.equal(rule.here, home);
  now = [];
  await rule.look();
  assert.equal(on, false, "a moment without any network");
  now = [work];
  await rule.look();
  assert.equal(on, true, "elsewhere it is back");
  // Somebody wants it at home all the same: until the network changes.
  now = [home];
  await rule.look();
  rule.asked();
  on = true;
  await rule.look();
  assert.equal(on, true, "the person has the last word");
  now = [work];
  await rule.look();
  now = [home];
  await rule.look();
  assert.equal(on, false, "the next time the rule holds");
  // Switched off elsewhere by the person: nothing brings it back.
  now = [work];
  await rule.look();
  rule.asked();
  on = false;
  now = [home];
  await rule.look();
  now = [work];
  await rule.look();
  assert.equal(on, false);
  now = [home];
  assert.equal(await rule.holdsBack(), true);
  now = [work];
  await rule.look();
  assert.equal(on, true, "the start at launch was only put off");
});

test("a proxy in the place of the tunnel", () => {
  const given = JSON.stringify({
    inbounds: [{ type: "tun", tag: "tun-in" }],
    dns: { servers: [], rules: [] },
    route: { rules: [{ inbound: "tun-in", action: "reject" }, { action: "sniff" }] },
  });
  const config = JSON.parse(useLocalProxy(given)) as { inbounds: { listen_port: number }[]; route: { rules: unknown[] } };
  assert.equal(config.inbounds.length, 1);
  assert.equal(config.inbounds[0].listen_port, PROXY_PORT);
  assert.deepEqual(config.route.rules, [{ action: "sniff" }]);
  const other = JSON.stringify({ inbounds: [{ type: "mixed" }] });
  assert.equal(useLocalProxy(other), other);
});

test("orders and files among the arguments", () => {
  assert.deepEqual(ordersIn(["VPN4TV", "--server", "nl", "--connect", "--add"]), [
    { order: "--server", with: "nl" },
    { order: "--connect", with: null },
    { order: "--add", with: null },
  ]);
  assert.equal(isQuiet("--toggle") && !isQuiet("--paste"), true);
  assert.equal(isKeyFile("/home/a/Work.CONF") && isKeyFile("C:\\k\\a.vpn"), true);
  assert.equal(isKeyFile("vless://a@b/c.conf") || isKeyFile("--x.conf") || isKeyFile("a.bpf"), false);
  assert.equal(keyFileName("/k/office.conf", "[Interface]\n"), "office");
  assert.equal(keyFileName("/k/list.txt", "vless://…"), "VPN4TV");
});

test("a clicked link without the slash Windows writes into it", () => {
  const link = "vpn4tv://aHR0cHM6Ly9leGFtcGxlLmNvbS9zdWI";
  for (const [given, meant] of [
    [`${link}/#Name`, `${link}#Name`],
    [`${link}/`, link],
    ["ss://a@b:1/?plugin=x#n", "ss://a@b:1?plugin=x#n"],
    ["awg://aB/cd==#n", "awg://aB/cd==#n"],
    ["https://example.com/sub/", "https://example.com/sub/"],
    ["sing-box://import-remote-profile?url=x", "sing-box://import-remote-profile?url=x"],
  ]) {
    assert.equal(clickedLink(given), meant);
  }
  assert.equal(decodeVpn4tvLink(clickedLink(`${link}/`)), "https://example.com/sub");
});

test("keys in a file and back", () => {
  const keys = [{ name: "Дом", key: "trojan://a@b:1" }, { name: "", key: "https://example.com/1" }];
  assert.deepEqual(readKeys(writeKeys(keys)), keys);
  for (const other of ["vless://a", "{}", "", '{"vpn4tvKeys":1}', '{"vpn4tvKeys"']) {
    assert.equal(readKeys(other), null);
  }
});

test("servers under their countries", () => {
  assert.deepEqual(["DE21N · 1", "UK 1", "🇳🇱 Amsterdam", "SS-1", "auto", "ZZ9", "Server"].map(serverCountry), ["DE", "GB", "NL", null, null, null, null]);
  const sorted = byCountry(["NL2", "DE10", "x", "DE2"], (tag) => tag, "en");
  assert.deepEqual(
    sorted.countries.map((country) => [country.name, country.items]),
    [
      ["Germany", ["DE2", "DE10"]],
      ["Netherlands", ["NL2"]],
    ],
  );
  assert.deepEqual(sorted.others, ["x"]);
});

test("the window knows countries as the shell does", () => {
  // The window's code stands alone (a submodule), so it has a copy of its own.
  const common = (path: string): string => {
    const text = readFileSync(new URL(path, import.meta.url), "utf-8");
    return text.slice(text.indexOf("const REGIONAL_A"), text.indexOf("    others: sorted(others),"));
  };
  assert.equal(common("../../../dashboard/src/lib/serverCountry.ts"), common("./serverCountry.ts"));
});

test("the name a link gives itself", () => {
  assert.equal(nameOfLink("vless://a@b:1#%D0%94%D0%BE%D0%BC"), "Дом");
  assert.equal(nameOfLink("vless://a@b:1#one\nvless://a@b:2#two"), "VPN4TV");
  assert.equal(nameOfLink("https://example.com/key"), "VPN4TV");
  assert.equal(nameOfLink("ss://a@b:1#100%"), "VPN4TV");
});
