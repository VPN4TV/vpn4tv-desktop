// VPN4TV: a refresh that only reorders the servers leaves a running service
// alone (serversOrder.ts). Run with scripts/test-converter.sh. Keys and hosts
// below are made up.

import assert from "node:assert/strict";
import { test } from "node:test";

import { generateConfig } from "./generator";
import { parseSubscription } from "./parser";
import { refreshStep, serversMark, serversRecord, xrayIdOf } from "./serversOrder";

const ee =
  "vless://11111111-2222-3333-4444-555555555501@ee.example.net:443" +
  "?security=reality&sni=www.example.com&fp=chrome&pbk=AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE&sid=ab12&flow=xtls-rprx-vision&type=tcp#EE1";
const al = "hysteria2://pass-al@al.example.net:443/?sni=example.net&insecure=0#AL2";
const sg =
  "vless://11111111-2222-3333-4444-555555555503@sg.example.net:443" +
  "?security=reality&sni=www.example.com&fp=chrome&pbk=AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE&sid=ab12&flow=xtls-rprx-vision&type=tcp#SG10";
const xh1 =
  "vless://11111111-2222-3333-4444-555555555511@cdn1.example.com:443" +
  "?security=tls&sni=cdn1.example.com&type=xhttp&path=%2Fdl&mode=packet-up#XH1";
const xh2 =
  "vless://11111111-2222-3333-4444-555555555512@cdn2.example.com:443" +
  "?security=tls&sni=cdn2.example.com&type=xhttp&path=%2Fdl&mode=packet-up#XH2";
const payload =
  "AAEBAQtiZWxsLmE0ZS5hcgULdnBuNHR2LXRlc3QGGGNkNzY1OWFmM2QzM2I3NDllMjIwYTcyOAIQYmVsbC5hNGUuYXI6ODQ0MwwOVlBONFRWIFRUIHRlc3Q";
const tt1 = `tt://?${payload}#US10T`;
const tt2 = `tt://?${payload}A#DE11T`;

const body = (...links: string[]): string => links.join("\n");
const profile = (subscription: string, xrayId?: string): string =>
  generateConfig(parseSubscription(subscription), { xrayId });

test("the links of this test parse", () => {
  assert.deepEqual(
    parseSubscription(body(ee, al, sg, xh1, xh2, tt1, tt2)).map((proxy) => proxy.tag),
    ["EE1", "AL2", "SG10", "XH1", "XH2", "US10T", "DE11T"],
  );
});

test("the mark of servers does not depend on their order", () => {
  const listed = serversMark(body(ee, xh1, al, tt1, sg, xh2, tt2));
  assert.equal(serversMark(body(tt2, xh2, sg, tt1, al, xh1, ee)), listed);
  assert.equal(serversMark(body(al, ee, tt2, xh2, tt1, xh1, sg)), listed);
});

test("the mark of servers follows the servers and the settings of the app", () => {
  const listed = serversMark(body(ee, al, xh1, tt1));
  assert.notEqual(serversMark(body(ee, al, xh1)), listed, "a server removed");
  assert.notEqual(serversMark(body(ee, al, xh1, tt1, sg)), listed, "a server added");
  assert.notEqual(serversMark(body(ee, al.replace("pass-al", "pass-new"), xh1, tt1)), listed, "other settings, same name");
  assert.notEqual(serversMark(body(ee, al, xh1, tt2)), listed, "another bridge key");
  assert.notEqual(serversMark(body(ee, al, xh1, tt1), { fakeDns: false }), serversMark(body(ee, al, xh1, tt1), { fakeDns: true }));
});

test("the profile itself does follow the order, bridges included", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  assert.notEqual(profile(body(ee, al, sg), id), profile(body(sg, al, ee), id));
  // The bridges' ports follow the order of the keys.
  const first = JSON.parse(profile(body(xh1, xh2, tt1, tt2), id));
  const second = JSON.parse(profile(body(xh2, xh1, tt2, tt1), id));
  const port = (config: any, tag: string): number =>
    config.outbounds.find((outbound: any) => outbound.tag === tag).server_port;
  assert.notEqual(port(first, "XH1"), port(second, "XH1"));
  assert.notEqual(port(first, "US10T"), port(second, "US10T"));
});

test("another order of the same servers leaves a running service alone", () => {
  const stored = profile(body(ee, xh1, al, tt1));
  const servers = serversMark(body(ee, xh1, al, tt1));
  const record = serversRecord(stored, servers);
  const reordered = body(tt1, al, xh1, ee);
  const generated = profile(reordered, xrayIdOf(stored));
  assert.notEqual(generated, stored);

  assert.equal(
    refreshStep({ stored, generated, record, servers: serversMark(reordered), running: true }),
    "keep-order",
  );
  // The service is down: the new order is stored as any change is.
  assert.equal(
    refreshStep({ stored, generated, record, servers: serversMark(reordered), running: false }),
    "write",
  );
});

test("a real change is stored whether the service runs or not", () => {
  const stored = profile(body(ee, al, tt1));
  const record = serversRecord(stored, serversMark(body(ee, al, tt1)));
  for (const changed of [body(al, ee, tt1, sg), body(al, ee), body(tt1, ee, al.replace("pass-al", "pass-new")), body(tt2, al, ee)]) {
    const generated = profile(changed);
    for (const running of [true, false]) {
      assert.equal(refreshStep({ stored, generated, record, servers: serversMark(changed), running }), "write");
    }
  }
});

test("a profile without a record, or stored by something else, is not taken for the recorded one", () => {
  const stored = profile(body(ee, al, sg));
  const servers = serversMark(body(ee, al, sg));
  const reordered = body(sg, ee, al);
  const generated = profile(reordered);
  const refresh = { generated, servers: serversMark(reordered), running: true };

  // An install updated from a version without the record.
  assert.equal(refreshStep({ ...refresh, stored, record: null }), "write");
  // No stored profile at all.
  assert.equal(refreshStep({ ...refresh, stored: null, record: serversRecord(stored, servers) }), "write");
  // The profile was edited or regenerated since the record was written.
  const edited = stored.replace('"info"', '"debug"');
  assert.notEqual(edited, stored);
  assert.equal(refreshStep({ ...refresh, stored: edited, record: serversRecord(stored, servers) }), "write");
});

test("a refresh that brings nothing new is the same profile", () => {
  const stored = profile(body(ee, al, sg));
  assert.equal(
    refreshStep({ stored, generated: profile(body(ee, al, sg)), record: null, servers: serversMark(body(ee, al, sg)), running: true }),
    "same",
  );
});

test("a refresh keeps the client id of the xray bridge", () => {
  const subscription = body(ee, xh1, al);
  const stored = profile(subscription);
  const id = xrayIdOf(stored);
  assert.match(id ?? "", /^[0-9a-f-]{36}$/);
  // Without the stored id the generator draws a new one: another profile each time.
  assert.notEqual(profile(subscription), stored);
  // With it, a subscription that brought nothing new gives the stored profile.
  assert.equal(profile(subscription, id), stored);
  assert.equal(
    refreshStep({ stored, generated: profile(subscription, id), record: null, servers: serversMark(subscription), running: true }),
    "same",
  );
});

test("a profile without an xray bridge has no client id to keep", () => {
  assert.equal(xrayIdOf(profile(body(ee, al, tt1))), undefined);
  assert.equal(xrayIdOf("not json"), undefined);
  assert.equal(xrayIdOf("{}"), undefined);
});
