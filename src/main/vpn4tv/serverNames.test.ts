import assert from "node:assert/strict";
import { test } from "node:test";

import { SINGBOX_PASSTHROUGH_TAG, asciiHost, parseLine, parseSubscription, plainNames } from "./parser";
import { type Json, obj, str } from "./support";

// A seller's mark behind «.ru», as in report L6MX28 (Android ServerNamesTest has the same cases).
const mark = "\u200d\u200b\u200c\u200c\u200b\u2060\ufeff\u200d";
const uuid = "6b0c1f0e-2f0e-4b53-9a0b-5d5b0c6f3a11";

test("characters nobody sees are no part of a name", () => {
  assert.equal(asciiHost(`cdn.example.ru${mark}`), "cdn.example.ru");
  assert.equal(asciiHost(`${mark}cdn.\u200bexample.ru\u00ad `), "cdn.example.ru");
  assert.equal(asciiHost(`192.0.2.1${mark}`), "192.0.2.1");
});

test("a national name goes in its xn-- form", () => {
  assert.equal(asciiHost("пример.рф"), "xn--e1afmkfd.xn--p1ai");
  assert.equal(asciiHost(`cdn.ПРИМЕР.рф${mark}`), "cdn.xn--e1afmkfd.xn--p1ai");
});

test("a plain name comes back as it is", () => {
  for (const name of ["", "example.com", "Example.COM", "192.0.2.1", "2001:db8::1", "[2001:db8::1]", "a.example,b.example", "*.example.com"]) {
    assert.equal(asciiHost(name), name);
  }
});

test("every name of a server from a link is cleaned, and its title is not", () => {
  const title = "👨‍👩‍👧 Дом";
  const proxy = parseLine(
    `vless://${uuid}@ws.example.ru${encodeURIComponent(mark)}:443?type=ws&security=tls&path=%2Fx` +
      `&sni=${encodeURIComponent(`sni.example.ru${mark}`)}&host=${encodeURIComponent("хост.рф")}#${encodeURIComponent(title)}`,
  );
  assert.ok(proxy);
  assert.equal(proxy.tag, title);
  assert.equal(proxy.server, "ws.example.ru");
  assert.equal(str(proxy.outbound, "server"), "ws.example.ru");
  assert.equal(str(obj(proxy.outbound, "tls"), "server_name"), "sni.example.ru");
  assert.ok(JSON.stringify(proxy.outbound).includes(asciiHost("хост.рф")));
  assert.ok(!/[^\x00-\x7f]/.test(JSON.stringify({ ...proxy.outbound, tag: "" })), JSON.stringify(proxy.outbound));
});

test("so is every name of an xhttp server, for the xray bridge", () => {
  const link =
    `vless://${uuid}@xh.example.ru${encodeURIComponent(mark)}:443?type=xhttp&security=tls&path=%2Fx` +
    `&sni=${encodeURIComponent(`sni.example.ru${mark}`)}&host=${encodeURIComponent(`host.example.ru${mark}`)}#X`;
  const proxy = parseLine(link);
  assert.ok(proxy?.xrayOutbound);
  const text = JSON.stringify(proxy.xrayOutbound);
  for (const name of ["xh.example.ru", "sni.example.ru", "host.example.ru"]) {
    assert.ok(text.includes(`"${name}"`), `${name} in ${text}`);
  }
  assert.ok(!/[^\x00-\x7f]/.test(text));
});

test("the bridges that read text get the clean name too", () => {
  const ini = `[Peer]\nEndpoint = wg.example.ru${mark}:51820\n`;
  const awg = plainNames({ tag: "W", type: "wireguard", server: `wg.example.ru${mark}`, serverPort: 51820, outbound: {}, awgIni: ini });
  assert.equal(awg.awgIni, "[Peer]\nEndpoint = wg.example.ru:51820\n");
});

test("a ready config of the core is left alone", () => {
  // «server» in a DNS rule is the tag of a DNS server there, and a tag may be in any language.
  const config = { inbounds: [{ type: "tun" }], outbounds: [], dns: { rules: [{ server: "днс" }] } };
  const [proxy] = parseSubscription(JSON.stringify(config));
  assert.equal(proxy?.tag, SINGBOX_PASSTHROUGH_TAG);
  assert.deepEqual((proxy?.outbound as Json).dns, { rules: [{ server: "днс" }] });
});
