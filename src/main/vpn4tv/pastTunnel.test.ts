// VPN4TV: the way past the tunnel (pastTunnel.ts). Run with
// scripts/test-converter.sh. The core's inbound is played by a small CONNECT
// proxy with a password, the key server by a plain HTTP server behind it. The
// links name a host that does not exist (key.invalid), and only the proxy
// knows where the server is: a request that does not ride the connection the
// proxy gave cannot arrive (the first version made its own, 2026-12-14).

import assert from "node:assert/strict";
import { type Server, createServer } from "node:http";
import { type AddressInfo, connect as netConnect } from "node:net";
import { after, before, test } from "node:test";
import { gzipSync } from "node:zlib";

import {
  PAST_TUNNEL_INBOUND,
  PAST_TUNNEL_OUTBOUND,
  type PastTunnelWay,
  applyPastTunnel,
  blamesPastTunnel,
  newPastTunnelWay,
  parsePastTunnelWay,
  pastTunnelFetch,
} from "./pastTunnel";

const WAY: PastTunnelWay = { port: 0, username: "user", password: "secret" };
const ASK = { timeoutMs: 3_000, maximumBytes: 64 * 1024 };

let keyServer: Server;
let proxy: Server;
let keyPort = 0;
/** What the proxy was asked to connect to, in order. */
const connects: string[] = [];

before(async () => {
  keyServer = createServer((request, response) => {
    switch (request.url) {
      case "/gen":
        response.writeHead(200, { "x-vpn4tv-gen": "7", "content-type": "text/plain" });
        response.end("7\nspread=120\n");
        break;
      case "/echo":
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ agent: request.headers["user-agent"], host: request.headers.host }));
        break;
      case "/moved":
        response.writeHead(302, { location: "/gen" });
        response.end();
        break;
      case "/loop":
        response.writeHead(302, { location: "/loop" });
        response.end();
        break;
      case "/gone":
        response.writeHead(404, "Not Found");
        response.end("no such key");
        break;
      case "/big":
        response.writeHead(200);
        response.end(Buffer.alloc(200 * 1024, 0x61));
        break;
      case "/packed":
        response.writeHead(200, { "content-encoding": "gzip" });
        response.end(gzipSync(Buffer.from("vless://packed")));
        break;
      case "/silent":
        // Never answered: the caller's timeout ends it.
        break;
      default:
        response.writeHead(500);
        response.end();
    }
  });
  await new Promise<void>((resolve) => keyServer.listen(0, "127.0.0.1", resolve));
  keyPort = (keyServer.address() as AddressInfo).port;

  proxy = createServer((_request, response) => {
    response.writeHead(405);
    response.end();
  });
  proxy.on("connect", (request, client) => {
    const expected = `Basic ${Buffer.from(`${WAY.username}:${WAY.password}`).toString("base64")}`;
    if (request.headers["proxy-authorization"] !== expected) {
      client.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
      return;
    }
    connects.push(request.url ?? "");
    const upstream = netConnect(keyPort, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection established\r\n\r\n");
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  WAY.port = (proxy.address() as AddressInfo).port;
});

after(() => {
  keyServer.closeAllConnections();
  proxy.closeAllConnections();
  keyServer.close();
  proxy.close();
});

const KEY_HOST = "key.invalid:8080";
const link = (path: string): string => `http://${KEY_HOST}${path}`;

test("a request goes through the inbound and comes back as fetch would give it", async () => {
  connects.length = 0;
  const answer = await pastTunnelFetch(WAY, link("/gen"), ASK);
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get("x-vpn4tv-gen"), "7");
  assert.equal(await answer.text(), "7\nspread=120\n");
  assert.deepEqual(connects, [KEY_HOST]);
});

test("the caller's headers reach the server, the Host is the server's own", async () => {
  const answer = await pastTunnelFetch(WAY, link("/echo"), {
    ...ASK,
    headers: { "User-Agent": "VPN4TV-Desktop/test" },
  });
  assert.deepEqual(await answer.json(), { agent: "VPN4TV-Desktop/test", host: KEY_HOST });
});

test("a wrong password is refused by the inbound", async () => {
  await assert.rejects(
    pastTunnelFetch({ ...WAY, password: "other" }, link("/gen"), ASK),
    /refused the connection \(407\)/,
  );
});

test("nothing listening on the port is a failure, not a hang", async () => {
  const closed = await newPastTunnelWay();
  await assert.rejects(pastTunnelFetch(closed, link("/gen"), ASK), /past the tunnel/);
});

test("a redirect is followed through the inbound, a loop of them is not", async () => {
  connects.length = 0;
  const answer = await pastTunnelFetch(WAY, link("/moved"), ASK);
  assert.equal(await answer.text(), "7\nspread=120\n");
  assert.equal(connects.length, 2);
  await assert.rejects(pastTunnelFetch(WAY, link("/loop"), ASK), /too many redirects/);
});

test("the server's own error is an answer", async () => {
  const answer = await pastTunnelFetch(WAY, link("/gone"), ASK);
  assert.equal(answer.status, 404);
  assert.equal(answer.statusText, "Not Found");
  assert.equal(await answer.text(), "no such key");
});

test("a body over the limit is refused", async () => {
  await assert.rejects(pastTunnelFetch(WAY, link("/big"), ASK), /exceeds 65536 bytes/);
});

test("a compressed body is read", async () => {
  const answer = await pastTunnelFetch(WAY, link("/packed"), ASK);
  assert.equal(await answer.text(), "vless://packed");
  assert.equal(answer.headers.get("content-encoding"), null);
});

test("a server that never answers ends at the timeout", async () => {
  const started = Date.now();
  await assert.rejects(pastTunnelFetch(WAY, link("/silent"), { ...ASK, timeoutMs: 300 }), /timeout/);
  assert.ok(Date.now() - started < 2_000);
});

test("only http and https are carried", async () => {
  await assert.rejects(pastTunnelFetch(WAY, "ftp://127.0.0.1/key", ASK), /not carried/);
});

test("a TLS handshake rides the same connection", async () => {
  // The server behind the proxy speaks plain HTTP: the client's hello must
  // reach it through the proxy (the server answers 400 or closes) and never
  // go to the name by itself (key.invalid does not resolve).
  connects.length = 0;
  await assert.rejects(pastTunnelFetch(WAY, "https://key.invalid/gen", ASK), /past the tunnel/);
  assert.deepEqual(connects, ["key.invalid:443"]);
});

const GENERATED = JSON.stringify({
  inbounds: [{ type: "tun", tag: "tun-in", auto_route: true }],
  outbounds: [
    { type: "selector", tag: "select", outbounds: ["a"] },
    { type: "vless", tag: "a" },
    { type: "direct", tag: "direct" },
  ],
  route: {
    rules: [{ ip_is_private: true, outbound: "direct" }],
    auto_detect_interface: true,
    final: "select",
  },
});

test("the config gets the inbound, its direct outbound and the rules ahead of every other", () => {
  const way = { port: 41234, username: "u", password: "p" };
  const { content, applied } = applyPastTunnel(GENERATED, way);
  assert.equal(applied, true);
  const config = JSON.parse(content);
  assert.deepEqual(config.inbounds[1], {
    type: "mixed",
    tag: PAST_TUNNEL_INBOUND,
    listen: "127.0.0.1",
    listen_port: 41234,
    users: [{ username: "u", password: "p" }],
  });
  assert.deepEqual(config.outbounds[3], { type: "direct", tag: PAST_TUNNEL_OUTBOUND });
  assert.deepEqual(config.route.rules, [
    { inbound: [PAST_TUNNEL_INBOUND], network: ["tcp"], action: "route", outbound: PAST_TUNNEL_OUTBOUND },
    { inbound: [PAST_TUNNEL_INBOUND], action: "reject" },
    { ip_is_private: true, outbound: "direct" },
  ]);
  // Nothing else of the config moved.
  assert.equal(config.route.final, "select");
  assert.equal(config.inbounds[0].tag, "tun-in");
  assert.equal(JSON.parse(GENERATED).inbounds.length, 1);
});

test("a config with nothing to go past, or no way to find the network, is left as it is", () => {
  const way = { port: 41234, username: "u", password: "p" };
  const noTun = JSON.stringify({ ...JSON.parse(GENERATED), inbounds: [{ type: "mixed", tag: "in" }] });
  assert.deepEqual(applyPastTunnel(noTun, way), { content: noTun, applied: false });
  const base = JSON.parse(GENERATED);
  const noDetect = JSON.stringify({ ...base, route: { rules: [], final: "select" } });
  assert.deepEqual(applyPastTunnel(noDetect, way), { content: noDetect, applied: false });
  const byName = JSON.stringify({ ...base, route: { default_interface: "en0" } });
  assert.equal(applyPastTunnel(byName, way).applied, true);
  assert.deepEqual(applyPastTunnel("not json", way), { content: "not json", applied: false });
  const noRoute = JSON.stringify({ inbounds: base.inbounds, outbounds: base.outbounds });
  assert.equal(applyPastTunnel(noRoute, way).applied, false);
});

test("a config that already has it is not given a second one", () => {
  const way = { port: 41234, username: "u", password: "p" };
  const once = applyPastTunnel(GENERATED, way).content;
  assert.deepEqual(applyPastTunnel(once, way), { content: once, applied: false });
});

test("a start that fails on the inbound is known by its name", () => {
  assert.equal(
    blamesPastTunnel("start inbound/mixed[past-tunnel-in]: listen tcp 127.0.0.1:41234: bind: address already in use"),
    true,
  );
  assert.equal(blamesPastTunnel("start inbound/tun[tun-in]: configure tun interface: operation not permitted"), false);
});

test("a way is a free port and a password of its own for each start", async () => {
  const first = await newPastTunnelWay();
  const second = await newPastTunnelWay();
  assert.ok(first.port > 0 && first.port < 65536);
  assert.notEqual(first.password, second.password);
  assert.notEqual(first.username, second.username);
  assert.ok(first.password.length >= 32);
});

test("the settings give back a way and nothing that is not one", async () => {
  const way = await newPastTunnelWay();
  assert.deepEqual(parsePastTunnelWay(JSON.parse(JSON.stringify(way))), way);
  assert.equal(parsePastTunnelWay(null), null);
  assert.equal(parsePastTunnelWay("41234"), null);
  assert.equal(parsePastTunnelWay({ port: 0, username: "u", password: "p" }), null);
  assert.equal(parsePastTunnelWay({ port: 70000, username: "u", password: "p" }), null);
  assert.equal(parsePastTunnelWay({ port: 41234.5, username: "u", password: "p" }), null);
  assert.equal(parsePastTunnelWay({ port: 41234, username: "u" }), null);
  assert.equal(parsePastTunnelWay({ port: "41234", username: "u", password: "p" }), null);
});
