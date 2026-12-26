// VPN4TV: a start without the server the core refuses. Run with scripts/test-converter.sh.

import assert from "node:assert/strict";
import { test } from "node:test";

import { MAX_SKIPPED, failedOutboundIndex, refusalReason, startSkippingRefused, withoutOutbound } from "./outboundSkip";

function config(servers: string[], preferred?: string): string {
  const select: Record<string, unknown> = { type: "selector", tag: "select", outbounds: ["auto", ...servers] };
  if (preferred !== undefined) {
    select.default = preferred;
  }
  return JSON.stringify({
    outbounds: [
      { type: "urltest", tag: "auto", outbounds: servers },
      select,
      ...servers.map((tag) => ({ type: "vless", tag, server: "192.0.2.1" })),
      { type: "direct", tag: "direct" },
    ],
    route: { final: "select" },
  });
}

const outbounds = (text: string): Array<Record<string, any>> => JSON.parse(text).outbounds;
const tags = (text: string): string[] => outbounds(text).map((outbound) => outbound.tag);

test("the core's error names the outbound by its number", () => {
  assert.equal(failedOutboundIndex("create service: initialize outbound[3]: invalid public_key"), 3);
  assert.equal(failedOutboundIndex("initialize outbound[12]: decode short_id: encoding/hex: odd length hex string"), 12);
  assert.equal(failedOutboundIndex("start service: start inbound/tun[tun-in]: permission denied"), null);
  assert.equal(refusalReason("create service: initialize outbound[3]: invalid public_key"), "invalid public_key");
});

test("the second server goes, with its places in both groups", () => {
  const result = withoutOutbound(config(["A", "B", "C"]), 3);
  assert.ok(result);
  assert.equal(result.tag, "B");
  assert.deepEqual(tags(result.config), ["auto", "select", "A", "C", "direct"]);
  assert.deepEqual(outbounds(result.config)[0].outbounds, ["A", "C"]);
  assert.deepEqual(outbounds(result.config)[1].outbounds, ["auto", "A", "C"]);
});

test("a group, direct, a number past the end or the last server is not left out", () => {
  const two = config(["A", "B"]);
  assert.equal(withoutOutbound(two, 0), null);
  assert.equal(withoutOutbound(two, 1), null);
  assert.equal(withoutOutbound(two, 4), null);
  assert.equal(withoutOutbound(two, 9), null);
  assert.equal(withoutOutbound("not json", 2), null);
  assert.equal(withoutOutbound(config(["A"]), 2), null);
});

test("the chosen default goes with its server", () => {
  const gone = withoutOutbound(config(["A", "B"], "B"), 3);
  assert.ok(gone);
  assert.equal("default" in outbounds(gone.config)[1], false);
  const kept = withoutOutbound(config(["A", "B"], "A"), 3);
  assert.ok(kept);
  assert.equal(outbounds(kept.config)[1].default, "A");
});

test("a start goes on without the servers the core refuses, and tells which", async () => {
  const handed: string[][] = [];
  const left: string[] = [];
  await startSkippingRefused(
    config(["A", "B", "C"]),
    async (content) => {
      handed.push(tags(content));
      const at = tags(content).indexOf("B");
      if (at >= 0) {
        throw new Error(`start service: initialize outbound[${at}]: invalid public_key`);
      }
    },
    (error) => (error as Error).message,
    (tag, reason) => left.push(`${tag}: ${reason}`),
  );
  assert.deepEqual(handed, [
    ["auto", "select", "A", "B", "C", "direct"],
    ["auto", "select", "A", "C", "direct"],
  ]);
  assert.deepEqual(left, ["B: invalid public_key"]);
});

test("another error, or a refusal with no way out, is thrown as it came", async () => {
  const other = new Error("start service: start inbound/tun[tun-in]: permission denied");
  await assert.rejects(
    startSkippingRefused(config(["A", "B"]), async () => { throw other; }, (e) => (e as Error).message, () => {}),
    other,
  );
  const last = new Error("initialize outbound[2]: invalid public_key");
  await assert.rejects(
    startSkippingRefused(config(["A"]), async () => { throw last; }, (e) => (e as Error).message, () => {}),
    last,
  );
});

test("no more than the limit are left out of one start", async () => {
  const servers = Array.from({ length: MAX_SKIPPED + 3 }, (_, i) => `S${i}`);
  let starts = 0;
  await assert.rejects(
    startSkippingRefused(
      config(servers),
      async () => {
        starts++;
        throw new Error("initialize outbound[2]: invalid public_key");
      },
      (e) => (e as Error).message,
      () => {},
    ),
  );
  assert.equal(starts, MAX_SKIPPED + 1);
});
