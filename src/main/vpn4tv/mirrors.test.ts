// VPN4TV: the signed list of mirrors (mirrorList.ts, mirrors.ts), the same cases
// as MirrorsTest.kt on Android. Run with scripts/test-converter.sh.

import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";

import { BUILT_IN_DATA, BUILT_IN_SIGNATURE, type MirrorList, checkList, chooseList, findList, listPauseMs } from "./mirrorList";
import { Mirrors } from "./mirrors";

const pair = () => generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const main = pair();
const reserve = pair();
const stranger = pair();
const spki = (key: typeof main): string => key.publicKey.export({ format: "der", type: "spki" }).toString("base64");
const KEYS = { main: spki(main), reserve: spki(reserve) };

function signed(list: string, by = main): { data: string; signature: string } {
  const data = Buffer.from(list, "utf8").toString("base64url");
  return { data, signature: sign("sha256", Buffer.from(data, "ascii"), by.privateKey).toString("base64url") };
}
function read(list: string, by = main): MirrorList | null {
  const { data, signature } = signed(list, by);
  return checkList(data, signature, KEYS);
}
function file(list: string, by = main): string {
  const { data, signature } = signed(list, by);
  return `{"v":1,"d":"${data}","s":"${signature}"}`;
}
const of = (number: number, ...bases: string[]): string => JSON.stringify({ seq: number, hosts: bases.map((u) => ({ u, ip: ["192.0.2.1"] })) });
const numbered = (number: number, by = main): MirrorList => read(of(number), by) as MirrorList;

test("the list of the build is signed and has a door; a changed one is none", () => {
  const built = checkList(BUILT_IN_DATA, BUILT_IN_SIGNATURE);
  assert.ok(built !== null && built.mirrors.length > 0 && !built.byReserve && built.number >= 1798467702, "write it anew");
  assert.ok(built.mirrors.every((mirror) => mirror.base.startsWith("https://") && mirror.addresses.length > 0));
  assert.equal(checkList(BUILT_IN_DATA.slice(0, 20) + (BUILT_IN_DATA[20] === "A" ? "B" : "A") + BUILT_IN_DATA.slice(21), BUILT_IN_SIGNATURE), null);
  assert.equal(checkList(BUILT_IN_DATA, `${BUILT_IN_SIGNATURE.slice(0, -4)}AAAA`), null);
  assert.equal(checkList("", ""), null);
  assert.equal(read(of(5), stranger), null);
});

test("the file is found in whatever it is wrapped in", () => {
  const own = `{"v":1,"d":"${BUILT_IN_DATA}","s":"${BUILT_IN_SIGNATURE}"}`;
  const document = JSON.stringify({ name: "projects/x/documents/m/list", fields: { j: { stringValue: own } }, createTime: "2026-12-28" });
  assert.ok(document.includes('\\"d\\":'));
  for (const answer of [own, `${own}\n`, document, `junk before ${own} and after`]) {
    assert.ok(findList(answer) !== null, answer.slice(0, 30));
  }
  for (const answer of ["", "{}", '{"v":2,"d":"a","s":"b"}', "<html>403</html>"]) {
    assert.equal(findList(answer), null);
  }
});

test("what is not understood is passed over, one by one", () => {
  const list = read(`{"seq":7,"new":{"a":1},"hosts":[
    {"u":"https://one.example","ip":["192.0.2.1","2001:db8::1","300.1.1.1","1","x",5],"later":true},
    {"u":"http://plain.example"}, {"u":"https://"}, {"u":5}, "text", null, {"ip":["192.0.2.2"]},
    {"u":"https://Two.example:8443/way/","ip":[]}, {"u":"https://user@three.example"}, {"u":"https://four.example/?q=1"}
   ],"lists":["https://list.example/m.json","ftp://no",7]}`) as MirrorList;
  assert.deepEqual(
    list.mirrors.map((mirror) => [mirror.base, mirror.host, mirror.addresses.join()]),
    [
      ["https://one.example", "one.example", "192.0.2.1"],
      ["https://Two.example:8443/way", "two.example", ""],
    ],
  );
  assert.deepEqual(list.places, ["https://list.example/m.json"]);
  assert.equal(read('{"seq":8,"hosts":[]}')?.mirrors.length, 0, "an empty list is a good one: the last door taken back");
  assert.equal(read('{"hosts":[]}'), null, "no number");
  assert.equal(read("[1,2]"), null, "no list at all");
});

test("the newest list wins, and the reserve key takes a stolen main key back", () => {
  const number = (have: MirrorList | null, ...received: MirrorList[]): number | undefined => chooseList(have, received)?.number;
  assert.equal(number(numbered(5), numbered(7), numbered(9), numbered(8)), 9);
  assert.equal(number(numbered(5), numbered(3), numbered(4)), 5);
  assert.equal(number(numbered(5)), 5);
  assert.equal(number(null, numbered(3)), 3);
  assert.equal(number(null), undefined);
  const thief = numbered(999_999);
  const ours = numbered(10, reserve);
  assert.equal(number(numbered(5), thief, ours), 10);
  assert.equal(number(thief, ours), 10);
  assert.equal(number(ours, numbered(1_000_000)), 10);
  assert.equal(number(ours, numbered(1_000_000), numbered(11, reserve)), 11);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7, 1000].map(listPauseMs), [600, 30, 60, 120, 240, 480, 600, 600, 600].map((seconds) => seconds * 1000));
});

/** Mirrors over a store in memory and a clock of the test's. */
function bench(own: string, answers: (host: string) => string) {
  const kept = new Map<string, unknown>();
  const asked: string[] = [];
  const lines: string[] = [];
  const clock = { now: 1_800_000_000_000 };
  const create = (): Mirrors =>
    new Mirrors({
      keep: { get: (name) => kept.get(name), set: (name, value) => void (value === null ? kept.delete(name) : kept.set(name, value)) },
      ask: async (place) => {
        const { host } = new URL(place);
        asked.push(host);
        return answers(host);
      },
      log: (line) => void lines.push(line),
      now: () => clock.now,
      keys: KEYS,
      own: read(own),
      othersWaitMs: 50,
    });
  return { create, asked, lines, clock };
}

test("the list is asked for everywhere, and the best of what came is kept", async () => {
  const { create, asked, lines, clock } = bench(of(5, "https://old.example"), (host) => {
    if (host.startsWith("firestore")) {
      return file(of(7, "https://new.example"));
    }
    if (host.startsWith("fastly")) {
      return file(of(999, "https://thief.example"), stranger);
    }
    throw new Error("connect ETIMEDOUT");
  });
  let mirrors = create();
  assert.deepEqual(mirrors.at("/x"), ["https://old.example/x"]);
  await Promise.all([mirrors.refresh(), mirrors.refresh()]);
  assert.deepEqual(mirrors.at("/x"), ["https://new.example/x"]);
  assert.equal(asked.length, 3, "who comes while another asks waits for that");
  assert.ok(lines.includes("mirrors: a list came from 1 places, 1 doors"), lines.join("\n"));
  assert.ok(lines.includes("mirrors: fastly.jsdelivr.net: no signed list in the answer"));
  await mirrors.refresh();
  assert.equal(asked.length, 3, "not so soon again");
  clock.now += 11 * 60_000;
  await mirrors.refresh();
  assert.equal(asked.length, 6);
  mirrors = create();
  assert.deepEqual(mirrors.at("/x"), ["https://new.example/x"], "kept for the next run");
  await mirrors.refreshWeekly();
  assert.equal(asked.length, 6);
  clock.now += 8 * 24 * 3_600_000;
  await mirrors.refreshWeekly();
  assert.equal(asked.length, 9);
});

test("the door that worked is the first for a day", () => {
  const { create, clock } = bench(of(5, "https://one.example", "https://two.example/way"), () => "");
  const mirrors = create();
  assert.equal(mirrors.last(), null);
  mirrors.worked("https://two.example/way/configs/1");
  assert.equal(mirrors.last()?.base, "https://two.example/way");
  assert.deepEqual(mirrors.at("/x", mirrors.last()), ["https://one.example/x"]);
  mirrors.worked("https://elsewhere.example/sub");
  assert.ok(mirrors.last() !== null, "somebody else's server says nothing");
  clock.now += 23 * 3_600_000;
  assert.ok(mirrors.last() !== null);
  clock.now += 2 * 3_600_000;
  assert.equal(mirrors.last(), null);
  mirrors.worked("https://one.example/gen");
  mirrors.worked("https://api.vpn4tv.com/gen");
  assert.equal(mirrors.last(), null, "the main address is back");
});
