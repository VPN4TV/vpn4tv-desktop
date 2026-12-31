import assert from "node:assert/strict";
import { test } from "node:test";

import { FakeAddresses, KEPT_MS, serverAsked } from "./fakeAddresses";
import { generateConfig } from "./generator";
import { parseSubscription } from "./parser";

const vless = "vless://11111111-1111-1111-1111-111111111111@192.0.2.1:443?security=tls&sni=example.com&type=tcp#One";
const withFakeDns = generateConfig(parseSubscription(vless), { fakeDns: true });
const without = generateConfig(parseSubscription(vless), { fakeDns: false });

test("a config after one with FakeDNS still knows the addresses given out", () => {
  const addresses = new FakeAddresses();
  assert.equal(addresses.forStart(withFakeDns, 1_000), withFakeDns);
  const next = JSON.parse(addresses.forStart(without, 500_000));
  assert.deepEqual(next.dns.servers.at(-1), {
    type: "fakeip",
    tag: "dns-fakeip",
    inet4_range: "198.18.0.0/15",
    inet6_range: "fc00::/18",
  });
  assert.equal(next.experimental.cache_file.store_fakeip, true);
  // Known, not given out: no rule asks the server.
  assert.equal(serverAsked(JSON.stringify(next)), null);
  assert.deepEqual(next.dns.rules, JSON.parse(without).dns.rules);
  assert.deepEqual(next.route, JSON.parse(without).route);
  // The next one within the hour as well, counted from the end of the config that gave them out.
  assert.ok(addresses.forStart(without, 500_000 + KEPT_MS).includes("fakeip"));
  assert.equal(addresses.forStart(without, 500_001 + KEPT_MS), without);
});

test("the server is taken over as it was: without IPv6 on this computer", () => {
  const addresses = new FakeAddresses();
  const config = JSON.parse(withFakeDns);
  delete config.dns.servers.find((server: { type: string }) => server.type === "fakeip").inet6_range;
  addresses.forStart(JSON.stringify(config), 1_000);
  const kept = JSON.parse(addresses.forStart(without, 2_000)).dns.servers.at(-1);
  assert.deepEqual(kept, { type: "fakeip", tag: "dns-fakeip", inet4_range: "198.18.0.0/15" });
});

test("without FakeDNS before, and in another provider's config, nothing changes", () => {
  const addresses = new FakeAddresses();
  assert.equal(addresses.forStart(without, 1_000), without);
  addresses.forStart(withFakeDns, 2_000);
  const another = JSON.stringify({ inbounds: [{ type: "tun" }], dns: { servers: [{ address: "tls://1.1.1.1", tag: "google" }] } });
  assert.equal(addresses.forStart(another, 3_000), another);
});
