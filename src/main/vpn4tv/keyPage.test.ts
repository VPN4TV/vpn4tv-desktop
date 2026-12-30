// VPN4TV: the key pages of VPN Generator and its clones (keyPage.ts). Run with
// scripts/test-converter.sh. The cases are those of Android's KeyPageTest and of
// the server's own test. Every key, host and password below is made up.

import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateSync, gzipSync } from "node:zlib";

import { type KeyAnswer, isKeyAddress, readKeyPage, throughPage, unfoldKeyPage } from "./keyPage";
import { parseSubscription } from "./parser";

const ID = "11111111-2222-4333-8444-555555555555";
const SUB = "https://sub.example/s/AbCd";
const MAIN = {
  id: ID,
  port: 443,
  address: "a.example",
  shortId: "0011aabb",
  publicKey: "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA",
  serverName: "www.example.com",
};
const SS = {
  host: "a.example",
  port: 24203,
  cipher: "chacha20-ietf-poly1305",
  password: "p".repeat(20),
  outline: { prefix: "HTTP/1.1 " },
};
const CONFIG = { name: "VPN_99_1700000000", domain: "k.example", version: 1 };
const WHOLE = { config: CONFIG, protocol0: MAIN, shadowsocks: SS, subscription: [SUB] };
const SERVER = `vless://${ID}@s1.example:443?type=tcp#S1`;

function pack(json: unknown, gzip = true): string {
  const text = Buffer.from(JSON.stringify(json));
  let number = BigInt(`0x${(gzip ? gzipSync(text) : deflateSync(text)).toString("hex")}`);
  let out = "";
  while (number > 0n) {
    out = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[Number(number % 58n)] + out;
    number /= 58n;
  }
  return out;
}

const says = (body: string, title?: string): KeyAnswer => ({ body, headers: new Headers(title === undefined ? {} : { "profile-title": title }) });
const tags = (body: string): string[] => parseSubscription(body).map((server) => server.tag);

test("every form of the link is read, gzip and zlib", () => {
  for (const gzip of [true, false]) {
    const data = pack(WHOLE, gzip);
    for (const link of [
      `https://s3.example.com/storage/g19n.html?search=${data}`,
      `https://s3.example.com/g19n.html?lang=ru&search=${data}&x=1`,
      `g19://open?search=${data}`,
      `g19://${data}`,
      `vgc://${data}`,
      `https://key.example/vgc://${data}`,
      `breakfast://${data}`,
    ]) {
      const page = readKeyPage(link);
      assert.equal(page?.address, link);
      assert.equal(page?.subscription, SUB);
      assert.equal(page?.links.length, 2);
      assert.deepEqual(unfoldKeyPage(link), [link]);
      assert.ok(isKeyAddress(link));
      // What the profile keeps is parsed as an address later on (ownKeyServer).
      assert.doesNotThrow(() => new URL(link));
    }
  }
});

test("the words around the link are not its address", () => {
  const link = `https://s3.example.com/g19n.html?search=${pack(WHOLE)}`;
  for (const text of [`Вот мой ключ: ${link}`, `${link} не работает`, `<a href="${link}">ключ</a>`, `Ваш ключ\n${link}\nИнструкция: https://x.example`]) {
    assert.deepEqual(unfoldKeyPage(text), [link]);
    assert.equal(isKeyAddress(text), false);
  }
});

test("the servers of the page are read by the parser", () => {
  const links = readKeyPage(`vgc://${pack(WHOLE)}`)?.links ?? [];
  const [reality, outline] = parseSubscription(links.join("\n"));
  assert.equal(reality.tag, "VPN_99_1700000000");
  assert.deepEqual([reality.type, reality.server, reality.serverPort], ["vless", "a.example", 443]);
  const outbound = reality.outbound as { flow?: string; tls?: { server_name?: string; reality?: { public_key?: string; short_id?: string } } };
  assert.equal(outbound.flow, "xtls-rprx-vision");
  assert.equal(outbound.tls?.server_name, "www.example.com");
  assert.deepEqual([outbound.tls?.reality?.public_key, outbound.tls?.reality?.short_id], [MAIN.publicKey, MAIN.shortId]);
  assert.equal(outline.tag, "VPN_99_1700000000 SS");
  assert.equal(
    outline.outlineUrl,
    "ss://Y2hhY2hhMjAtaWV0Zi1wb2x5MTMwNTpwcHBwcHBwcHBwcHBwcHBwcHBwcA==@a.example:24203?prefix=HTTP%2F1.1%20#VPN_99_1700000000%20SS",
  );
});

test("several main servers: by priority, without the spare ones; no subscription, no address", () => {
  const page = readKeyPage(
    `vgc://${pack({
      config: CONFIG,
      protocol0: [
        { ...MAIN, address: "c.example", priority: 3 },
        { ...MAIN, address: "f.example", fallback: true },
        { ...MAIN, address: "b.example", priority: 1 },
      ],
    })}`,
  );
  assert.equal(page?.subscription, null);
  assert.deepEqual(
    parseSubscription(page?.links.join("\n") ?? "").map((server) => `${server.server} ${server.tag}`),
    ["b.example VPN_99_1700000000", "c.example VPN_99_1700000000 2"],
  );
  assert.deepEqual(unfoldKeyPage(page?.address ?? ""), page?.links);
});

test("AmneziaWG in the words the parser reads, a plain WireGuard left out", () => {
  const Peer = { Endpoint: "w.example:51820", PublicKey: "cHVibGlj", PresharedKey: "c2hhcmVk" };
  const own = { Address: "10.8.0.2/32, fd00::2/128", PrivateKey: "cHJpdmF0ZQ+/=" };
  const wireguard = { Interface: { ...own, Jc: 4, Jmin: 40, Jmax: 70, S1: 10, S2: 20, H1: 1, H2: 2, H3: 3, H4: 4 }, Peer };
  const [server] = parseSubscription(readKeyPage(`vgc://${pack({ config: CONFIG, wireguard })}`)?.links.join("\n") ?? "");
  for (const line of ["PrivateKey = cHJpdmF0ZQ+/=", "Address = 10.8.0.2/32,fd00::2/128", "Jc = 4", "Jmin = 40", "Jmax = 70", "S1 = 10", "S2 = 20", "H4 = 4", "PresharedKey = c2hhcmVk", "Endpoint = w.example:51820"]) {
    assert.ok(server.awgIni?.split("\n").includes(line), line);
  }
  assert.deepEqual(readKeyPage(`vgc://${pack({ config: CONFIG, wireguard: { Interface: own, Peer } })}`)?.links, []);
});

test("everything else is read as before", () => {
  for (const text of [
    "https://sub.example.com/api/v1/client?token=abcdef",
    `https://sub.example.com/s/x?search=${"A".repeat(80)}`,
    "ssconf://k.example/x",
    SERVER,
    "https://api.vpn4tv.com/configs/1/abc",
    "как подключить телевизор?",
    "",
    `https://x.example/p?search=${pack({ hello: "мир".repeat(20) })}`,
    `https://x.example/p?search=${"z".repeat(9000)}`,
  ]) {
    assert.equal(readKeyPage(text), null, text.slice(0, 40));
    assert.deepEqual(unfoldKeyPage(text), [text]);
  }
  assert.ok(isKeyAddress("https://sub.example.com/api"));
  assert.equal(isKeyAddress(SERVER), false);
});

test("a small link that unpacks to megabytes is refused, and quickly", () => {
  const bomb = pack({ protocol0: MAIN, x: "a".repeat(3e6) });
  assert.ok(bomb.length < 8000);
  const from = Date.now();
  assert.equal(readKeyPage(`https://x.example/p?search=${bomb}`), null);
  assert.ok(Date.now() - from < 500);
});

test("servers that cannot stand in a link are left out", () => {
  for (const address of ["a.example/x", "u@a.example", "a.example?x=1", "a b", ""]) {
    assert.deepEqual(readKeyPage(`vgc://${pack({ protocol0: { ...MAIN, address } })}`)?.links, [], address);
  }
  assert.deepEqual(readKeyPage(`vgc://${pack({ protocol0: { ...MAIN, port: 70000 } })}`)?.links, []);
  assert.match(readKeyPage(`vgc://${pack({ protocol0: { ...MAIN, address: "2001:db8::1" } })}`)?.links[0] ?? "", /@\[2001:db8::1\]:443\?/u);
});

test("a download puts the servers of the page after the subscription, one in base64 too", async () => {
  const page = readKeyPage(`vgc://${pack(WHOLE)}`);
  assert.ok(page);
  for (const adding of [true, false]) {
    for (const body of [`${SERVER}\n`, Buffer.from(`${SERVER}\n`).toString("base64")]) {
      const asked: string[] = [];
      const got = await throughPage(page, adding, async (link) => {
        asked.push(link);
        return says(body, "OTTER");
      });
      assert.deepEqual(asked, [SUB]);
      assert.deepEqual(tags(got.body), ["S1", "VPN_99_1700000000", "VPN_99_1700000000 SS"]);
      assert.equal(got.headers.get("profile-title"), "OTTER");
      // The page's name is for a new key only.
      assert.equal(got.name, adding ? "VPN_99_1700000000" : undefined);
    }
  }
});

test("a subscription that is a whole config stays as it is", async () => {
  const page = readKeyPage(`vgc://${pack(WHOLE)}`);
  assert.ok(page);
  const config = JSON.stringify({ inbounds: [{ type: "tun" }], outbounds: [{ type: "direct", tag: "direct" }] });
  const xray = JSON.stringify({
    outbounds: [{ protocol: "vless", tag: "X1", settings: { vnext: [{ address: "x.example", port: 443, users: [{ id: ID }] }] }, streamSettings: { network: "tcp" } }],
  });
  for (const body of [config, xray]) {
    assert.ok(parseSubscription(body).length > 0);
    for (const adding of [true, false]) {
      assert.equal((await throughPage(page, adding, async () => says(body))).body, body);
    }
  }
});

test("a silent subscription leaves the page's servers only to a new key", async () => {
  const page = readKeyPage(`vgc://${pack(WHOLE)}`);
  assert.ok(page);
  const fails = async (): Promise<KeyAnswer> => {
    throw new Error("HTTP 502");
  };
  for (const bad of [fails, async () => says("<!DOCTYPE html><html></html>"), async () => says("")]) {
    assert.equal((await throughPage(page, true, bad)).body, page.links.join("\n"));
  }
  // At a refresh the servers of the subscription would go out of the key: it fails, and the profile stays.
  await assert.rejects(throughPage(page, false, fails), /HTTP 502/u);
  assert.deepEqual(tags((await throughPage(page, false, async () => says("<html></html>"))).body), []);
  // Nothing but a subscription in the page: its failure is the answer.
  const only = readKeyPage(`vgc://${pack({ config: CONFIG, subscription: [SUB] })}`);
  assert.ok(only);
  await assert.rejects(throughPage(only, true, fails), /HTTP 502/u);
});
