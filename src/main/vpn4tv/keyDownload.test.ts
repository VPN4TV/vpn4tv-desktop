// VPN4TV: the download of a key (keyDownload.ts, infra.ts, httpAnswer.ts). Run
// with scripts/test-converter.sh. The chain is run against ways that answer or
// fail as told; the requests under it against servers on this computer.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { type AddressInfo, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { gzipSync } from "node:zlib";

import { wholeFetch } from "./httpAnswer";
import { INFRA_ANCHOR, anchorFetch, isOwnServer, mirrorUrl, otherAddress } from "./infra";
import { type Ask, KeyServerUnreachable, downloadKey } from "./keyDownload";

const API = "https://api.vpn4tv.com/configs/1/SECRET";
const BELL = "https://bell.a4e.ar/configs/1/SECRET";
const OTHER = "https://keys.example/sub/SECRET";

const refused = (): Error => new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND x"), { code: "ENOTFOUND" }) });
const silent = (): Error => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
const says = (status: number, body = "vless://x"): Response => new Response(body, { status, headers: { "profile-title": "Key" } });

type Step = Response | Error;

/** Ways that give the next prepared step for "<way> <host>", and the list of what was asked. [doors] are the mirrors of the signed list, [last] the one that worked within the day. */
function ways(steps: Record<string, Step[]>, tunnel = false, doors: string[] = [], last: string | null = null) {
  const asked: string[] = [];
  const notes: { line: string; came: boolean }[] = [];
  const worked: string[] = [];
  const list = doors.map((host) => ({ base: `https://${host}`, host, addresses: ["192.0.2.1"] }));
  const mirrors = {
    last: () => list.find((mirror) => mirror.host === last) ?? null,
    list: () => ({ number: 1, mirrors: list, places: [], byReserve: false, data: "", signature: "" }),
    refresh: async () => {},
    worked: (url: string) => void worked.push(new URL(url).host),
  };
  const way = (name: string): Ask => async (url, timeoutMs) => {
    const key = `${name} ${new URL(url).host}`;
    const limit = [5_000, 15_000, 30_000].includes(timeoutMs) ? `${timeoutMs / 1000} s` : timeoutMs < 5_000 ? "less" : "the rest";
    asked.push(`${key} ${limit}`);
    const step = steps[key]?.shift();
    if (step === undefined) {
      throw new Error(`not expected: ${key}`);
    }
    if (step instanceof Error) {
      throw step;
    }
    return step;
  };
  const run = (url: string, pastFirst = false, totalMs?: number) =>
    downloadKey(
      url,
      { usual: way("usual"), past: () => (tunnel ? way("past") : null), anchor: way("anchor"), mirrors },
      { pastFirst, timeoutMs: 30_000, pauseMs: 1, totalMs, note: (line, came) => notes.push({ line, came }) },
    );
  return { run, asked, notes, worked };
}

test("a key that comes straight from its link is one request and no note", async () => {
  const { run, asked, notes } = ways({ "usual api.vpn4tv.com": [says(200)] });
  const response = await run(API);
  assert.equal(await response.text(), "vless://x");
  assert.deepEqual(asked, ["usual api.vpn4tv.com 5 s"]);
  assert.deepEqual(notes, []);
});

test("api closed at once: the mirror by name answers, with its headers", async () => {
  const { run, asked, notes } = ways({ "usual api.vpn4tv.com": [refused()], "usual bell.a4e.ar": [says(200)] });
  const response = await run(API);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("profile-title"), "Key");
  assert.deepEqual(asked, ["usual api.vpn4tv.com 5 s", "usual bell.a4e.ar 15 s"]);
  assert.deepEqual(notes, [
    { line: "key: https://api.vpn4tv.com/… failed: getaddrinfo ENOTFOUND x; https://bell.a4e.ar/… answered HTTP 200", came: true },
  ]);
});

test("a silent api gets two quick tries before the mirror", async () => {
  const { run, asked } = ways({ "usual api.vpn4tv.com": [silent(), silent()], "usual bell.a4e.ar": [says(200)] });
  assert.equal((await run(API)).status, 200);
  assert.deepEqual(asked, ["usual api.vpn4tv.com 5 s", "usual api.vpn4tv.com 5 s", "usual bell.a4e.ar 15 s"]);
});

test("neither name answers: the mirror by its address", async () => {
  const { run, asked, notes } = ways({
    "usual api.vpn4tv.com": [refused()],
    "usual bell.a4e.ar": [refused()],
    "anchor bell.a4e.ar": [says(200)],
  });
  assert.equal((await run(API)).status, 200);
  assert.equal(asked.at(-1), "anchor bell.a4e.ar 30 s");
  assert.match(notes[0].line, /; the mirror's address answered HTTP 200$/);
});

test("nothing answers: an error that says who and why, and nothing secret", async () => {
  const { run, notes } = ways({
    "usual api.vpn4tv.com": [refused()],
    "usual bell.a4e.ar": [silent()],
    "anchor bell.a4e.ar": [new Error("connect ETIMEDOUT 152.53.207.6:443")],
  });
  await assert.rejects(run(API), (error: Error) => {
    assert.ok(error instanceof KeyServerUnreachable);
    assert.equal(
      error.message,
      "https://api.vpn4tv.com/… failed: getaddrinfo ENOTFOUND x; https://bell.a4e.ar/… failed: no answer in 15 s; " +
        "the mirror's address failed: connect ETIMEDOUT <address>:443",
    );
    return true;
  });
  assert.equal(notes.length, 1);
  assert.equal(notes[0].came, false);
  assert.match(notes[0].line, /^key: https:\/\/api\.vpn4tv\.com\/… failed: getaddrinfo ENOTFOUND x; .*the mirror's address failed: connect ETIMEDOUT/);
  assert.doesNotMatch(notes[0].line, /SECRET/);
});

test("neither of the two answers: every mirror of the list, and the next download begins at the one that did", async () => {
  const doors = ["one.example", "two.example"];
  const { run, asked, notes, worked } = ways(
    {
      "usual api.vpn4tv.com": [refused()],
      "usual bell.a4e.ar": [refused()],
      "anchor bell.a4e.ar": [refused()],
      "usual one.example": [says(404, "gone")],
      "anchor one.example": [refused()],
      "usual two.example": [refused()],
      "anchor two.example": [says(200)],
    },
    false,
    doors,
  );
  assert.equal((await run(API)).status, 200);
  assert.deepEqual(asked.slice(0, 3), ["usual api.vpn4tv.com 5 s", "usual bell.a4e.ar 15 s", "anchor bell.a4e.ar 30 s"]);
  assert.deepEqual(asked.slice(3).sort(), ["anchor one.example 15 s", "anchor two.example 15 s", "usual one.example 15 s", "usual two.example 15 s"]);
  assert.deepEqual(worked, ["two.example"]);
  assert.match(notes[0].line, /; the mirror two\.example answered HTTP 200$/);
  const next = ways({ "usual two.example": [says(200)] }, false, doors, "two.example");
  assert.equal((await next.run(API)).status, 200);
  assert.deepEqual(next.asked, ["usual two.example 15 s"]);
  const back = ways({ "usual two.example": [refused()], "anchor two.example": [refused()], "usual api.vpn4tv.com": [says(200)] }, false, doors, "two.example");
  assert.equal((await back.run(API)).status, 200);
  assert.deepEqual(back.worked, ["api.vpn4tv.com"], "the main address is back");
  // Nobody but a mirror that refuses: its word is said at the end.
  const refusing = ways(
    { "usual api.vpn4tv.com": [refused()], "usual bell.a4e.ar": [refused()], "anchor bell.a4e.ar": [refused()], "usual one.example": [says(404, "gone")], "anchor one.example": [refused()] },
    false,
    ["one.example"],
  );
  assert.equal((await refusing.run(API)).status, 404);
  // Somebody else's link knows nothing of our doors.
  const other = ways({ "usual keys.example": [says(500)] }, false, doors, "two.example");
  assert.equal((await other.run(OTHER)).status, 500);
  assert.deepEqual(other.asked, ["usual keys.example 30 s"]);
});

test("an error status of api is asked of the mirror too, whose answer is final", async () => {
  const mended = ways({ "usual api.vpn4tv.com": [says(502, "bad gateway")], "usual bell.a4e.ar": [says(200)] });
  assert.equal((await mended.run(API)).status, 200);
  assert.deepEqual(mended.notes, [
    { line: "key: https://api.vpn4tv.com/… answered HTTP 502; https://bell.a4e.ar/… answered HTTP 200", came: true },
  ]);
  const gone = ways({ "usual api.vpn4tv.com": [says(404, "none")], "usual bell.a4e.ar": [says(404, "none there")] });
  const response = await gone.run(API);
  assert.equal(response.status, 404);
  assert.equal(await response.text(), "none there");
  assert.deepEqual(gone.asked, ["usual api.vpn4tv.com 5 s", "usual bell.a4e.ar 5 s"], "an answer in hand: a short wait for the mirror");
  assert.deepEqual(gone.notes, [
    { line: "key: https://api.vpn4tv.com/… answered HTTP 404; https://bell.a4e.ar/… answered HTTP 404", came: false },
  ]);
});

test("an error status of api stands when the mirror cannot be reached", async () => {
  const { run, asked, notes } = ways({
    "usual api.vpn4tv.com": [says(404, "none")],
    "usual bell.a4e.ar": [silent()],
    "anchor bell.a4e.ar": [refused()],
  });
  const response = await run(API);
  assert.equal(response.status, 404);
  assert.equal(await response.text(), "none");
  assert.deepEqual(asked, ["usual api.vpn4tv.com 5 s", "usual bell.a4e.ar 5 s", "anchor bell.a4e.ar 5 s"]);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].came, false);
});

test("a link to the mirror has api behind it, another provider's nothing", async () => {
  const down = ways({ "usual bell.a4e.ar": [refused()], "usual api.vpn4tv.com": [says(200)] });
  assert.equal((await down.run(BELL)).status, 200);
  assert.deepEqual(down.asked, ["usual bell.a4e.ar 5 s", "usual api.vpn4tv.com 15 s"]);
  const names = ways({ "usual bell.a4e.ar": [refused()], "usual api.vpn4tv.com": [refused()], "anchor bell.a4e.ar": [says(200)] });
  assert.equal((await names.run(BELL)).status, 200);
  assert.equal(names.asked.at(-1), "anchor bell.a4e.ar 30 s");
  const other = ways({ "usual keys.example": [refused()] });
  await assert.rejects(other.run(OTHER), KeyServerUnreachable);
  assert.deepEqual(other.asked, ["usual keys.example 30 s"]);
  const refusing = ways({ "usual keys.example": [says(403, "no")] });
  assert.equal((await refusing.run(OTHER)).status, 403);
  assert.deepEqual(refusing.notes, [{ line: "key: https://keys.example/… answered HTTP 403", came: false }]);
});

test("all of it together has a limit", async () => {
  const slow: Ask = (_url, timeoutMs) =>
    new Promise((_, reject) => setTimeout(() => reject(silent()), Math.min(timeoutMs, 40)));
  const started = Date.now();
  let calls = 0;
  const counted: Ask = (url, timeoutMs) => {
    calls += 1;
    return slow(url, timeoutMs);
  };
  await assert.rejects(
    downloadKey(API, { usual: counted, past: () => counted, anchor: counted, mirrors: { last: () => null, list: () => null, refresh: async () => {}, worked: () => {} } }, { pastFirst: false, timeoutMs: 30_000, pauseMs: 1, totalMs: 100, note: () => {} }),
    KeyServerUnreachable,
  );
  assert.ok(Date.now() - started < 1_000);
  assert.ok(calls >= 3 && calls <= 5, `${calls} requests in the time for three, and the mirror's address after them`);
});

test("a tunnel that carries nothing: each address once past it", async () => {
  const first = ways({ "usual api.vpn4tv.com": [silent()], "past api.vpn4tv.com": [says(200)] }, true);
  assert.equal((await first.run(API)).status, 200);
  assert.deepEqual(first.asked, ["usual api.vpn4tv.com 5 s", "past api.vpn4tv.com 5 s"]);
  assert.match(first.notes[0].line, /api\.vpn4tv\.com\/… past the tunnel answered HTTP 200$/);
  const second = ways(
    {
      "usual api.vpn4tv.com": [silent(), silent()],
      "past api.vpn4tv.com": [new Error("past the tunnel: timeout")],
      "usual bell.a4e.ar": [silent()],
      "past bell.a4e.ar": [says(200)],
    },
    true,
  );
  assert.equal((await second.run(API)).status, 200);
  assert.deepEqual(second.asked, [
    "usual api.vpn4tv.com 5 s",
    "past api.vpn4tv.com 5 s",
    "usual api.vpn4tv.com 5 s",
    "usual bell.a4e.ar 15 s",
    "past bell.a4e.ar 15 s",
  ]);
  assert.match(second.notes[0].line, /past the tunnel failed: timeout;/);
});

test("past the tunnel first when asked so, and then not again", async () => {
  const straight = ways({ "past api.vpn4tv.com": [says(200)] }, true);
  assert.equal((await straight.run(API, true)).status, 200);
  assert.deepEqual(straight.asked, ["past api.vpn4tv.com 5 s"]);
  const mirror = ways({ "past api.vpn4tv.com": [refused()], "past bell.a4e.ar": [says(200)] }, true);
  assert.equal((await mirror.run(API, true)).status, 200);
  const through = ways(
    {
      "past api.vpn4tv.com": [says(502)],
      "past bell.a4e.ar": [refused()],
      "usual api.vpn4tv.com": [refused()],
      "usual bell.a4e.ar": [says(200)],
    },
    true,
  );
  assert.equal((await through.run(API, true)).status, 200);
  assert.equal(through.asked.filter((line) => line.startsWith("past")).length, 2);
  assert.match(through.notes[0].line, /^key: https:\/\/api\.vpn4tv\.com\/… past the tunnel answered HTTP 502; /);
  // The server answered past the tunnel and nobody through it: its answer stands.
  const closed = ways(
    {
      "past api.vpn4tv.com": [says(403, "closed")],
      "past bell.a4e.ar": [says(403, "closed")],
      "usual api.vpn4tv.com": [silent(), silent()],
      "usual bell.a4e.ar": [silent()],
      "anchor bell.a4e.ar": [silent()],
    },
    true,
  );
  assert.equal((await closed.run(API, true)).status, 403);
  assert.ok(closed.asked.slice(1).every((line) => line.endsWith(" 5 s")));
});

test("our links and the mirror's", () => {
  assert.equal(mirrorUrl("https://api.vpn4tv.com/poll?uuid=x"), "https://bell.a4e.ar/poll?uuid=x");
  assert.equal(mirrorUrl("https://example.com/poll"), "https://example.com/poll");
  assert.equal(isOwnServer(API), true);
  assert.equal(isOwnServer(BELL), true);
  assert.equal(isOwnServer(OTHER), false);
  assert.equal(isOwnServer("not a link"), false);
  assert.equal(otherAddress(API), BELL);
  assert.equal(otherAddress(BELL), API);
  assert.equal(otherAddress(OTHER), null);
  // The same as in the Android and the Apple apps.
  assert.deepEqual(INFRA_ANCHOR, { ip: "152.53.207.6", port: 443, name: "bell.a4e.ar" });
});

// ---- the requests themselves

let server: Server;
let base = "";

before(async () => {
  server = createServer((request, response) => {
    switch (request.url) {
      case "/packed":
        response.writeHead(200, { "content-encoding": "gzip", "profile-title": "Packed" });
        response.end(gzipSync(Buffer.from("vless://packed")));
        break;
      case "/stalls":
        // The first kilobytes come, the rest never does.
        response.writeHead(200, { "content-length": "100000" });
        response.write(Buffer.alloc(4096, 0x61));
        break;
      case "/big":
        response.writeHead(200);
        response.end(Buffer.alloc(200 * 1024, 0x61));
        break;
      case "/none":
        response.writeHead(204);
        response.end();
        break;
      default:
        response.writeHead(404, "Not Found");
        response.end("no such key");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
});

const ASK = { timeoutMs: 3_000, maximumBytes: 64 * 1024 };

test("an answer is read whole and decoded", async () => {
  const packed = await wholeFetch(`${base}/packed`, ASK);
  assert.equal(await packed.text(), "vless://packed");
  assert.equal(packed.headers.get("content-encoding"), null);
  assert.equal(packed.headers.get("profile-title"), "Packed");
  const gone = await wholeFetch(`${base}/gone`, ASK);
  assert.equal(gone.status, 404);
  assert.equal(gone.statusText, "Not Found");
  assert.equal(await gone.text(), "no such key");
  assert.equal((await wholeFetch(`${base}/none`, ASK)).status, 204);
});

test("a server may say anything after the status", async () => {
  const says = (line: string): Promise<{ url: string; close: () => void }> =>
    new Promise((resolve) => {
      const plain = createTcpServer((socket) => {
        socket.on("error", () => {});
        socket.once("data", () => socket.end(`HTTP/1.1 ${line}\r\nContent-Length: 9\r\nConnection: close\r\n\r\nvless://x`));
      });
      plain.listen(0, "127.0.0.1", () =>
        resolve({ url: `http://127.0.0.1:${(plain.address() as AddressInfo).port}/`, close: () => plain.close() }));
    });
  const ready = await says("200 Готово");
  const answer = await wholeFetch(ready.url, ASK);
  assert.equal(answer.status, 200);
  assert.equal(await answer.text(), "vless://x");
  ready.close();
  const odd = await says("999 Odd");
  await assert.rejects(wholeFetch(odd.url, ASK), /HTTP 999/);
  odd.close();
});

test("the limit covers the body: an answer that stops half way is no answer", async () => {
  const started = Date.now();
  await assert.rejects(wholeFetch(`${base}/stalls`, { ...ASK, timeoutMs: 300 }), { name: "TimeoutError" });
  assert.ok(Date.now() - started < 2_000);
  await assert.rejects(wholeFetch(`${base}/big`, ASK), /exceeds 65536 bytes/);
});

test("the mirror by its address: its name and certificate, the link's path, any framing of the body", async (context) => {
  const folder = mkdtempSync(join(tmpdir(), "vpn4tv-anchor-"));
  const at = (name: string): string => join(folder, name);
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=mirror.test",
      "-addext", "subjectAltName=DNS:mirror.test", "-keyout", at("key.pem"), "-out", at("cert.pem")], { stdio: "ignore" });
  } catch {
    rmSync(folder, { recursive: true, force: true });
    context.skip("no openssl here");
    return;
  }
  const ca = readFileSync(at("cert.pem"), "utf8");
  const secure = createTlsServer({ key: readFileSync(at("key.pem")), cert: ca }, (request, response) => {
    if (request.url === "/silent") {
      return;
    }
    if (request.url === "/stalls") {
      response.writeHead(200, { "content-length": "100000" });
      response.write("a");
      return;
    }
    // Two writes and no length: a chunked body.
    response.writeHead(200, { "x-path": request.url ?? "", "x-host": request.headers.host ?? "", "x-agent": request.headers["user-agent"] ?? "" });
    response.write("vless://");
    response.end("chunked");
  });
  await new Promise<void>((resolve) => secure.listen(0, "127.0.0.1", resolve));
  const to = { ip: "127.0.0.1", port: (secure.address() as AddressInfo).port, name: "mirror.test", ca };
  try {
    const answer = await anchorFetch("https://bell.a4e.ar/configs/1/x?y=z", { ...ASK, headers: { "User-Agent": "VPN4TV-Desktop/test" } }, to);
    assert.equal(answer.status, 200);
    assert.equal(await answer.text(), "vless://chunked");
    assert.equal(answer.headers.get("x-path"), "/configs/1/x?y=z");
    assert.equal(answer.headers.get("x-host"), `mirror.test:${to.port}`);
    assert.equal(answer.headers.get("x-agent"), "VPN4TV-Desktop/test");
    for (const path of ["/silent", "/stalls"]) {
      await assert.rejects(anchorFetch(`https://bell.a4e.ar${path}`, { ...ASK, timeoutMs: 300 }, to), { name: "TimeoutError" });
    }
    await assert.rejects(anchorFetch("https://bell.a4e.ar/", ASK, { ...to, name: "bell.a4e.ar" }), /altnames|certificate/i);
    await assert.rejects(anchorFetch("https://bell.a4e.ar/", ASK, { ...to, ca: undefined }), /self-signed|certificate/i);
  } finally {
    secure.closeAllConnections();
    secure.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
