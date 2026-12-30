// VPN4TV: the time requests past the tunnel (deviceTime.ts). Run with
// scripts/test-converter.sh. Keys and hosts below are made up.

import assert from "node:assert/strict";
import { test } from "node:test";

import { timePastTunnel } from "./deviceTime";
import { injectResolvedHosts } from "./dns";
import { generateConfig, ntpDirectRule } from "./generator";
import { parseSubscription } from "./parser";
import { applyRussiaDirect } from "./russiaDirect";
import type { Json } from "./support";

const ee =
  "vless://11111111-2222-3333-4444-555555555501@ee.example.net:443" +
  "?security=reality&sni=www.example.com&fp=chrome&pbk=AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE&sid=ab12&flow=xtls-rprx-vision&type=tcp#EE1";
const naive = "naive+https://user:pass@nl.example.net:443#NL1N";

const config = (...links: string[]): string => generateConfig(parseSubscription(links.join("\n")), {});
const routeRules = (content: string): Json[] => (JSON.parse(content).route.rules as Json[]) ?? [];
const dnsRules = (content: string): Json[] => (JSON.parse(content).dns.rules as Json[]) ?? [];
const isTime = (rule: Json): boolean => JSON.stringify(rule) === JSON.stringify(ntpDirectRule());

test("a profile that carries UDP sends the time requests direct, first of all", () => {
  const before = config(ee, naive);
  assert.equal(routeRules(before).some(isTime), false);
  const rules = routeRules(timePastTunnel(before));
  assert.deepEqual(rules.slice(0, 2).map((rule) => rule.action), ["sniff", "hijack-dns"]);
  assert.equal(isTime(rules[2]), true);
  assert.equal(rules.length, routeRules(before).length + 1);
});

test("a profile that refuses UDP keeps its one time rule ahead of the refusal", () => {
  const rules = routeRules(timePastTunnel(config(naive)));
  assert.equal(rules.filter(isTime).length, 1);
  assert.equal(rules[rules.length - 1].action, "reject");
});

test("the names of time servers are asked past the tunnel, ahead of FakeDNS and behind the pinned servers", () => {
  const rules = dnsRules(timePastTunnel(injectResolvedHosts(config(ee), { "ee.example.net": ["192.0.2.1"] })));
  assert.equal(rules[0].server, "dns-hosts");
  assert.equal(rules[1].server, "dns-direct");
  assert.equal((rules[1].domain as string[]).includes("time.windows.com"), true);
  assert.deepEqual(rules[1].domain_suffix, ["ntp.org"]);
  assert.equal(rules[rules.length - 1].server, "dns-fakeip");
});

test("Russia direct still applies after it", () => {
  const result = applyRussiaDirect(timePastTunnel(config(ee, naive)), {});
  assert.equal(result.applied, true, result.state);
  assert.equal(routeRules(result.content).filter(isTime).length, 1);
  assert.equal(dnsRules(result.content)[0].server, "dns-direct");
});

test("a foreign config is left alone", () => {
  const foreign = '{"dns":{"servers":[{"tag":"google"}]},"outbounds":[{"tag":"direct"}],"route":{"rules":[]}}';
  assert.equal(timePastTunnel(foreign), foreign);
  assert.equal(timePastTunnel("not json"), "not json");
});
