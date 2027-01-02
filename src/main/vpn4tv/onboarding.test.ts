import assert from "node:assert/strict";
import { test } from "node:test";

import {
  appMark,
  decodeProfileTitle,
  deviceHeaders,
  formatPairingCode,
  isExpired,
  newHwid,
  newPairingCode,
  parseUpdateInterval,
  parseUserInfo,
  pollOutcome,
  resilientGet,
  telegramDeepLink,
  telegramQRLink,
} from "./onboarding";

test("hwid is a hyphen-free uuid, stable per call site", () => {
  const hwid = newHwid();
  assert.match(hwid, /^[0-9a-f]{32}$/i);
  assert.notEqual(hwid, newHwid(), "each install gets its own id");
});

test("pairing code is 10 digits and formats into groups", () => {
  const code = newPairingCode();
  assert.match(code, /^\d{10}$/);
  assert.equal(formatPairingCode("1234567890"), "1 234 567 890");
  assert.equal(formatPairingCode("short"), "short");
});

test("telegram links: QR uses https, the button uses tg://", () => {
  const uuid = "abc123";
  assert.equal(telegramQRLink(uuid, "1.0.4"), "https://telegram.me/VPN4TV_Bot?start=abc123_v1-0-4");
  assert.equal(telegramDeepLink(uuid, "1.0.4"), "tg://resolve?domain=VPN4TV_Bot&start=abc123_v1-0-4");
});

test("the version behind the id is one the bot takes, or none", () => {
  // The bot's own rule (parseStart of the head, 2026-12-28): with anything else behind it the id is lost.
  const behind = /_v(\d{1,2}-\d{1,2}-\d{1,3})(?:-a(\d{1,2}))?$/;
  const id = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
  for (const version of ["1.0.4", "1.12.103", "1.0.4-beta.2"]) {
    const start = new URL(telegramQRLink(id, version)).searchParams.get("start") ?? "";
    assert.match(start, behind, version);
    assert.equal(start.replace(behind, ""), id);
    assert.ok(start.length <= 64, "Telegram's limit");
  }
  assert.equal(appMark("1.0.4-beta.2"), "_v1-0-4");
  for (const version of ["", "dev", "1.0", "v1.0.4", "1.0.1000", "123.0.1"]) {
    assert.equal(appMark(version), "", version);
  }
});

test("the proxy for Telegram is the one the server names, and nothing else is taken from there", () => {
  const webproxy = "tg://webproxy?server=proxy.example.com&secret=dd00000000000000000000000000000000";
  const proxy = (answer: unknown) => {
    const outcome = pollOutcome(JSON.stringify(answer));
    assert.equal(outcome.kind, "empty");
    return outcome.kind === "empty" ? outcome.proxy : undefined;
  };
  assert.equal(proxy({ type: "timeout", tg: [webproxy, "tg://proxy?server=192.0.2.10"] }), webproxy);
  assert.equal(proxy({ type: "timeout", tg: ["https://t.me/webproxy?server=a", 7, null, "tg://proxy?server=192.0.2.10"] }), "tg://proxy?server=192.0.2.10");
  assert.equal(proxy({ type: "timeout" }), null);
  for (const tg of [[], webproxy, {}, ["tg://resolve?domain=x"], ["file:///etc/passwd"], [` ${webproxy}`], ["tg://webproxy"]]) {
    assert.equal(proxy({ type: "timeout", tg }), null, JSON.stringify(tg));
  }
  // A page of the network's own is no answer of our server: what it named before stays.
  assert.deepEqual(pollOutcome("<html>login</html>"), { kind: "networkError" });
  assert.deepEqual(pollOutcome(null), { kind: "networkError" });
  assert.equal(pollOutcome('{"type":"user_info","tg":["x"]}').kind, "data");
});

test("device headers carry the id, platform and version", () => {
  const headers = deviceHeaders({ hwid: "deadbeef", version: "1.0.0" });
  assert.equal(headers["x-hwid"], "deadbeef");
  assert.equal(headers["x-device-os"], "desktop");
  assert.equal(headers["x-ver-os"], "1.0.0");
  assert.equal(headers["User-Agent"], "VPN4TV-Desktop/1.0.0");
});

test("subscription-userinfo parsing", () => {
  const info = parseUserInfo("upload=100; download=200; total=1000; expire=1805410844");
  assert.deepEqual(info, { upload: 100, download: 200, total: 1000, expireEpochSec: 1805410844 });
  assert.equal(parseUserInfo(""), undefined);
  assert.equal(parseUserInfo("garbage"), undefined);
});

test("expiry check uses seconds", () => {
  assert.equal(isExpired({ expireEpochSec: 1 }), true);
  assert.equal(isExpired({ expireEpochSec: Math.floor(Date.now() / 1000) + 3600 }), false);
  assert.equal(isExpired(undefined), false);
  assert.equal(isExpired({}), false);
});

test("profile-title decodes plain and base64 forms", () => {
  assert.equal(decodeProfileTitle("VPN4TV Premium"), "VPN4TV Premium");
  const encoded = Buffer.from("Подписка", "utf8").toString("base64");
  assert.equal(decodeProfileTitle(`base64:${encoded}`), "Подписка");
  assert.equal(decodeProfileTitle(null), undefined);
});

test("profile-update-interval is a number of hours or nothing", () => {
  assert.equal(parseUpdateInterval("12"), 12);
  assert.equal(parseUpdateInterval(""), undefined);
  assert.equal(parseUpdateInterval(null), undefined);
  assert.equal(parseUpdateInterval("soon"), undefined);
});

test("a poll goes by the link, then to the mirror by its address", async () => {
  const POLL = "https://api.vpn4tv.com/poll?uuid=1234567890";
  const run = async (url: string, usual: () => Response, anchor: () => Response) => {
    const asked: string[] = [];
    const text = await resilientGet(url, {}, 1_000, null, {
      usual: async (link) => (asked.push(`usual ${link}`), usual()),
      anchor: async (link) => (asked.push(`anchor ${link}`), anchor()),
    });
    return { asked, text };
  };
  const fails = (): Response => {
    throw new TypeError("fetch failed");
  };
  const says = (body: string, status = 200) => () => new Response(body, { status });
  assert.deepEqual(await run(POLL, says("straight"), fails), { asked: [`usual ${POLL}`], text: "straight" });
  const both = [`usual ${POLL}`, "anchor https://bell.a4e.ar/poll?uuid=1234567890"];
  assert.deepEqual(await run(POLL, fails, says("by the mirror")), { asked: both, text: "by the mirror" });
  assert.deepEqual(await run(POLL, says("bad gateway", 502), says("by the mirror")), { asked: both, text: "by the mirror" });
  assert.deepEqual(await run(POLL, fails, fails), { asked: both, text: null });
  assert.deepEqual(await run(POLL, fails, says("bad gateway", 502)), { asked: both, text: null });
  assert.deepEqual(await run("https://example.com/x", fails, says("no")), { asked: ["usual https://example.com/x"], text: null });
});
