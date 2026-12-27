// VPN4TV: a start without the server the core refuses. Run with scripts/test-converter.sh.

import assert from "node:assert/strict";
import { test } from "node:test";

import { generateConfig } from "./generator";
import {
  MAX_SKIPPED,
  failedOutboundIndex,
  generateSkippingRefused,
  refusalReason,
  serverPosition,
  startSkippingRefused,
  withoutOutbound,
} from "./outboundSkip";
import { parseSubscription, type ProxyConfig } from "./parser";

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

// The check when a key is added or refreshed.

const ss = (tag: string, method = "aes-128-gcm"): string =>
  `ss://${Buffer.from(`${method}:password`).toString("base64")}@192.0.2.1:8388#${tag}`;

function proxies(...lines: string[]): ProxyConfig[] {
  return parseSubscription(lines.join("\n"));
}

/** A check as the core's: refuses the first server whose method is «bogus», by its number in the config. */
async function refusingBogus(text: string): Promise<void> {
  const index = outbounds(text).findIndex((outbound) => outbound.method === "bogus");
  if (index >= 0) {
    throw new Error(`initialize outbound[${index}]: unknown method: bogus`);
  }
}

const words = (error: unknown): string => (error instanceof Error ? error.message : String(error));

test("the place among the servers is the place in the generator's input", () => {
  const generated = generateConfig(proxies(ss("A"), ss("B"), ss("C")));
  const all = outbounds(generated);
  ["A", "B", "C"].forEach((tag, place) => {
    assert.equal(serverPosition(generated, all.findIndex((outbound) => outbound.tag === tag)), place, tag);
  });
  for (const group of ["auto", "select", "direct"]) {
    assert.equal(serverPosition(generated, all.findIndex((outbound) => outbound.tag === group)), null, group);
  }
  assert.equal(serverPosition(generated, all.length), null);
  assert.equal(serverPosition(generated, -1), null);
  assert.equal(serverPosition("not json", 2), null);
});

test("a key is kept without the servers the core refuses", async () => {
  const skipped: string[] = [];
  const made = await generateSkippingRefused(
    proxies(ss("A"), ss("B", "bogus"), ss("C"), ss("D", "bogus")),
    (servers) => generateConfig(servers),
    refusingBogus,
    words,
    (proxy, reason) => skipped.push(`${proxy.tag}: ${reason}`),
  );
  assert.deepEqual(skipped, ["B: unknown method: bogus", "D: unknown method: bogus"]);
  assert.deepEqual(outbounds(made).find((outbound) => outbound.tag === "auto")?.outbounds, ["A", "C"]);
  assert.deepEqual(outbounds(made).find((outbound) => outbound.tag === "select")?.outbounds, ["auto", "A", "C"]);
  assert.ok(!made.includes("bogus"));
});

test("of two servers of one name the refused one goes, found by its place", async () => {
  const skipped: ProxyConfig[] = [];
  const made = await generateSkippingRefused(
    proxies(ss("A"), ss("A", "bogus"), ss("B")),
    (servers) => generateConfig(servers),
    refusingBogus,
    words,
    (proxy) => skipped.push(proxy),
  );
  assert.deepEqual(skipped.map((proxy) => proxy.outbound.method), ["bogus"]);
  assert.deepEqual(outbounds(made).find((outbound) => outbound.tag === "auto")?.outbounds, ["A", "B"]);
});

test("a key the core takes is generated and checked once", async () => {
  let checks = 0;
  const input = proxies(ss("A"), ss("B"));
  const made = await generateSkippingRefused(
    input,
    (servers) => generateConfig(servers),
    async () => {
      checks++;
    },
    words,
    () => assert.fail("nothing to leave out"),
  );
  assert.equal(checks, 1);
  assert.equal(made, generateConfig(input));
});

test("the only server, another error and too many refusals are told as they came", async () => {
  const generate = (servers: ProxyConfig[]): string => generateConfig(servers);
  const none = (): void => {};
  await assert.rejects(
    generateSkippingRefused(proxies(ss("A", "bogus")), generate, refusingBogus, words, none),
    /initialize outbound\[2\]: unknown method: bogus/,
  );
  // Every server refused: the last one is not left out, and its error is the one shown.
  await assert.rejects(
    generateSkippingRefused(proxies(ss("A", "bogus"), ss("B", "bogus")), generate, refusingBogus, words, none),
    /unknown method: bogus/,
  );
  const other = async (): Promise<void> => {
    throw new Error("initialize inbound[0]: something else");
  };
  await assert.rejects(generateSkippingRefused(proxies(ss("A"), ss("B")), generate, other, words, none), /something else/);
  // A group named by the error is no server to leave out.
  const group = async (): Promise<void> => {
    throw new Error("initialize outbound[0]: missing tags");
  };
  await assert.rejects(generateSkippingRefused(proxies(ss("A"), ss("B")), generate, group, words, none), /missing tags/);
  const bad = (count: number): string[] => Array.from({ length: count }, (_, at) => ss(`S${at}`, "bogus"));
  await assert.rejects(
    generateSkippingRefused(proxies(...bad(MAX_SKIPPED + 2), ss("Good")), generate, refusingBogus, words, none),
    /unknown method: bogus/,
  );
  const few = await generateSkippingRefused(proxies(...bad(MAX_SKIPPED), ss("Good")), generate, refusingBogus, words, none);
  assert.deepEqual(outbounds(few).find((outbound) => outbound.tag === "auto")?.outbounds, ["Good"]);
});

test("a refusal at the reading stage names the server too", async () => {
  // The words of the core itself (fddd06dea), taken from a running client on 2026-12-27.
  const transport = "decode config: outbounds[3].transport: unknown transport type: xhttp";
  assert.equal(failedOutboundIndex(transport), 3);
  assert.equal(refusalReason(transport), "transport: unknown transport type: xhttp");
  assert.equal(failedOutboundIndex("decode config: outbounds[12]: unknown outbound type: nosuchtype"), 12);
  assert.equal(refusalReason("decode config: outbounds[12]: unknown outbound type: nosuchtype"), "unknown outbound type: nosuchtype");
  const port = "decode config: outbounds[3].server_port: json: cannot unmarshal number 70000 into Go struct field VLESSOutboundOptions.ServerOptions.server_port of type uint16";
  assert.equal(failedOutboundIndex(port), 3);
  assert.ok(refusalReason(port).startsWith("server_port: json: cannot unmarshal number 70000"));
  assert.equal(failedOutboundIndex("decode config: duplicate outbound/endpoint tag: auto"), null);
  assert.equal(failedOutboundIndex("decode config: inbounds[0].address: bad"), null);

  const tried: string[][] = [];
  await startSkippingRefused(
    config(["A", "B"]),
    async (content) => {
      tried.push(tags(content));
      if (tags(content).includes("B")) throw new Error(`decode config: outbounds[${tags(content).indexOf("B")}].obfs: unknown obfs type: none`);
    },
    words,
    () => {},
  );
  assert.deepEqual(tried.at(-1), ["auto", "select", "A", "direct"]);
});

test("a stop asked for between the tries ends them", async () => {
  let tries = 0;
  const refuse = async (): Promise<void> => {
    tries++;
    throw new Error("initialize outbound[2]: invalid public_key");
  };
  await assert.rejects(
    startSkippingRefused(config(["A", "B", "C"]), refuse, words, () => assert.fail("no try after the stop"), () => false),
    /invalid public_key/,
  );
  assert.equal(tries, 1);
});

test("a server named as one of our own outbounds gets another name", () => {
  const generated = generateConfig(proxies(ss("auto"), ss("select"), ss("direct"), ss("Good")));
  assert.deepEqual(tags(generated), ["auto", "select", "auto_2", "select_2", "direct_2", "Good", "direct"]);
  assert.deepEqual(outbounds(generated)[0].outbounds, ["auto_2", "select_2", "direct_2", "Good"]);
});

test("a ready config is not cut down to the direct way out", () => {
  // sing-box's own example: the server first, then direct, no route.final.
  // Without the server the core makes "direct" the default, and "Connected"
  // would mean everything past the VPN.
  const server = (tag: string) => ({ type: "vless", tag, server: "192.0.2.1" });
  const direct = { type: "direct", tag: "direct" };
  const selector = (tag: string, ...members: string[]) => ({ type: "selector", tag, outbounds: members });
  const ready = (final: string | null, ...entries: unknown[]) =>
    JSON.stringify({ outbounds: entries, route: final === null ? {} : { final } });
  assert.equal(withoutOutbound(ready(null, server("proxy"), direct), 0), null);
  assert.equal(withoutOutbound(ready(null, server("proxy"), direct, server("spare")), 0), null);
  assert.equal(withoutOutbound(ready("proxy", server("proxy"), direct), 0), null);
  assert.equal(
    withoutOutbound(ready("select", selector("select", "proxy", "direct"), server("proxy"), direct), 1),
    null,
    "direct inside the group",
  );
  assert.equal(
    withoutOutbound(
      ready("select", selector("select", "A", "B"), selector("sites", "select", "direct"), server("A"), server("B"), direct),
      2,
    ),
    null,
    "direct inside another group",
  );
  assert.equal(withoutOutbound(ready("nowhere", selector("select", "A", "B"), server("A"), server("B")), 1), null);

  // A group of servers alone as the way out goes on without one of them, and keeps the last.
  const first = withoutOutbound(ready(null, selector("proxy", "A", "B"), server("A"), server("B"), direct), 1);
  assert.deepEqual(tags(first!.config), ["proxy", "B", "direct"]);
  assert.equal(withoutOutbound(first!.config, 1), null);
});

test("a server without a name is named after its address", () => {
  const generated = generateConfig(proxies(ss(""), ss(" "), ss("Good")));
  const members = outbounds(generated)[0].outbounds as string[];
  assert.equal(new Set(members).size, 3);
  assert.ok(members.every((member) => member.trim().length > 0) && members.includes("Good"));
  assert.ok(members.every((member) => tags(generated).includes(member)));
});
