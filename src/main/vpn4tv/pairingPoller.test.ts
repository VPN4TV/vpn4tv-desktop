// VPN4TV: the question of the add-key screen (pairingPoller.ts). The tests hold
// both ends: every question comes to them, and they say when it connects and
// what it gets. So what happens first is theirs to say, not the machine's speed.
// The same cases as PairingPollerTest.kt on Android. Run with
// scripts/test-converter.sh.

import assert from "node:assert/strict";
import { type AddressInfo, type Socket, createServer } from "node:net";
import { test } from "node:test";

import { anchorFetch } from "./infra";
import type { PollOutcome } from "./onboarding";
import { PairingPoller, type PollPlace, type PollPlaces, type PollTimes } from "./pairingPoller";

const NOTHING = '{"type":"timeout"}';
const KEY = '{"type":"vpn_config_processed","config":["https://api/configs/1/x"]}';
const NAME = '{"type":"user_info","data":{"first_name":"A"}}';
const LONG = 60_000;
const never = new AbortController().signal;
const sleep = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

interface Call {
  at: string;
  connect: () => void;
  says: (body: string) => void;
  fails: () => void;
  letGo: Promise<void>;
}

function bench(known: string[] = [], others: string[] = []) {
  const waiting: Call[] = [];
  const takers: ((call: Call) => void)[] = [];
  const answeredAt: string[] = [];
  const count = { searches: 0 };
  const working = { name: "api" };
  const place = (name: string, id: string): PollPlace => ({
    name,
    ask: (connected, signal) =>
      new Promise((resolve, reject) => {
        const letGo = new Promise<void>((gone) => signal.addEventListener("abort", () => gone()));
        void letGo.then(() => reject(new Error("aborted")));
        const call: Call = { at: `${name} ${id}`, connect: connected, says: resolve, fails: () => reject(new Error("reset")), letGo };
        const taker = takers.shift();
        if (taker === undefined) {
          waiting.push(call);
        } else {
          taker(call);
        }
      }),
  });
  const places: PollPlaces = {
    usual: (id) => [place("api", id), place("bell", id)],
    known: (id) => known.map((name) => place(name, id)),
    others: async (id) => {
      count.searches += 1;
      return others.map((name) => place(name, id));
    },
    answered: (at) => void answeredAt.push(at.name),
  };
  /** Long limits unless a test is about them. */
  const poller = (times: Partial<PollTimes> = {}): PairingPoller =>
    new PairingPoller(places, { joinAfterMs: LONG, othersAfterMs: LONG, silentAfterMs: LONG, steadyAfterMs: 1, pauseMs: 1, longPauseMs: LONG, ...times }, working);
  const next = async (at?: string): Promise<Call> => {
    const call = waiting.shift() ?? (await new Promise<Call>((resolve) => takers.push(resolve)));
    if (at !== undefined) {
      assert.equal(call.at, at);
    }
    return call;
  };
  return { poller, next, waiting, working, answeredAt, count };
}

const kind = (outcome: PollOutcome): string => outcome.kind;

test("a main address that connects is asked alone", async () => {
  const { poller, next, waiting, working } = bench();
  const asking = poller({ joinAfterMs: 200 });
  const answer = asking.ask("a", never);
  const call = await next("api a");
  call.connect();
  await sleep(350);
  assert.equal(waiting.length, 0, "the mirror is not needed");
  assert.equal(asking.link, "connected");
  call.says(NOTHING);
  assert.equal(kind(await answer), "empty");
  assert.equal(working.name, "api");
});

test("a silent main address is joined by the mirror and let go of once that answers", async () => {
  const { poller, next, working } = bench();
  const asking = poller({ joinAfterMs: 20 });
  const answer = asking.ask("a", never);
  const main = await next("api a");
  const mirror = await next("bell a");
  mirror.connect();
  mirror.says(NOTHING);
  assert.equal(kind(await answer), "empty");
  await main.letGo;
  // An empty answer is an answer: from now on the mirror first, for the other id as well.
  assert.equal(working.name, "bell");
  const second = asking.ask("b", never);
  (await next("bell b")).says(KEY);
  assert.equal(kind(await second), "data");
});

test("a slow main address is not given up, and one that fails hands over at once", async () => {
  const slow = bench();
  const first = slow.poller({ joinAfterMs: 20 }).ask("a", never);
  const main = await slow.next("api a");
  const mirror = await slow.next("bell a");
  main.connect();
  main.says(KEY);
  assert.equal(kind(await first), "data");
  await mirror.letGo;
  assert.equal(slow.working.name, "api");
  const failing = bench();
  const second = failing.poller().ask("a", never);
  (await failing.next("api a")).fails();
  (await failing.next("bell a")).says(NOTHING);
  assert.equal(kind(await second), "empty");
  // A page of the network's own is no answer.
  const page = bench();
  const third = page.poller().ask("a", never);
  const login = await page.next("api a");
  login.connect();
  login.says("<html>Please log in</html>");
  (await page.next("bell a")).says(KEY);
  assert.equal(kind(await third), "data");
});

test("a mirror that failed is asked again while the main address is silent, and not while the other holds the question", async () => {
  const silent = bench();
  const first = silent.poller({ joinAfterMs: 20, longPauseMs: 1 }).ask("a", never);
  const main = await silent.next("api a");
  let mirror = await silent.next("bell a");
  mirror.connect();
  mirror.fails();
  (await silent.next("bell a")).fails();
  mirror = await silent.next("bell a");
  mirror.connect();
  mirror.says(KEY);
  assert.equal(kind(await first), "data");
  await main.letGo;
  const holding = bench();
  const second = holding.poller({ joinAfterMs: 100, longPauseMs: 50 }).ask("a", never);
  (await holding.next("api a")).fails();
  mirror = await holding.next("bell a");
  mirror.connect();
  await sleep(250);
  assert.equal(holding.waiting.length, 0);
  mirror.says(NOTHING);
  assert.equal(kind(await second), "empty");
});

test("nobody answers, or our server is at fault", async () => {
  const shut = bench();
  const asking = shut.poller();
  const answer = asking.ask("a", never);
  (await shut.next("api a")).fails();
  (await shut.next("bell a")).fails();
  assert.equal(kind(await answer), "networkError");
  assert.equal(asking.link, "noConnection");
  assert.equal(shut.count.searches, 1, "the mirrors of the list were looked for");
  // Both are reached and answer 502 at once, round after round, while our server restarts: nothing the user could check.
  const fault = bench([], ["door"]);
  const again = fault.poller({ steadyAfterMs: LONG });
  for (let round = 0; round < 3; round += 1) {
    const outcome = again.ask("a", never);
    for (const at of ["api a", "bell a"]) {
      const call = await fault.next(at);
      call.connect();
      call.fails();
    }
    assert.equal(kind(await outcome), "networkError");
    assert.equal(again.link, "connecting");
  }
  assert.equal(fault.count.searches, 0, "the way is open");
});

test("a long silence is said while the question goes on, and one id does not hide the other's connection", async () => {
  const { poller, next } = bench();
  const asking = poller({ joinAfterMs: 10, silentAfterMs: 50 });
  const links: string[] = [];
  asking.onLink = (link) => void links.push(link);
  const first = asking.ask("a", never);
  await next("api a");
  const mirror = await next("bell a");
  await sleep(120);
  mirror.connect();
  await sleep(30);
  const second = asking.ask("b", never);
  (await next("api b")).fails();
  (await next("bell b")).fails();
  assert.equal(kind(await second), "networkError");
  assert.deepEqual(links, ["noConnection", "connected"]);
  mirror.says(NOTHING);
  await first;
});

test("a connection that comes after the answer counts for nothing", async () => {
  const { poller, next } = bench();
  const asking = poller({ joinAfterMs: 20 });
  const answer = asking.ask("a", never);
  const main = await next("api a");
  (await next("bell a")).says(NOTHING);
  await answer;
  await main.letGo;
  main.connect();
  const lost = asking.ask("a", never);
  (await next("bell a")).fails();
  (await next("api a")).fails();
  await lost;
  assert.equal(asking.link, "noConnection", "nothing stands");
});

test("the mirrors of the list join when the network is shut", async () => {
  const fail = bench([], ["door"]);
  let answer = fail.poller().ask("id", never);
  (await fail.next("api id")).fails();
  (await fail.next("bell id")).fails();
  (await fail.next("door id")).says(NAME);
  assert.equal(kind(await answer), "data");
  assert.deepEqual(fail.answeredAt, ["door"]);
  assert.equal(fail.working.name, "api", "a mirror has no place among the usual two");

  const silent = bench([], ["door", "other"]);
  answer = silent.poller({ othersAfterMs: 1 }).ask("id", never);
  const main = await silent.next("api id");
  await silent.next("door id");
  (await silent.next("other id")).says(NOTHING);
  assert.equal(kind(await answer), "empty");
  await main.letGo;
  assert.equal(silent.count.searches, 1);

  const known = bench(["door"], ["door", "other"]);
  answer = known.poller().ask("id", never);
  await known.next("api id");
  (await known.next("door id")).says(NOTHING);
  assert.equal(kind(await answer), "empty");
  assert.equal(known.count.searches, 0, "no search while one answers");

  const none = bench([], ["door"]);
  const asking = none.poller();
  answer = asking.ask("id", never);
  for (const at of ["api id", "bell id", "door id"]) {
    (await none.next(at)).fails();
  }
  assert.equal(kind(await answer), "networkError");
  assert.equal(asking.link, "noConnection");
  assert.equal(none.count.searches, 1, "once per question");
});

test("both ids are listened to at once and asked again after every answer", async () => {
  const { poller, next } = bench();
  const asking = poller({ longPauseMs: 1 });
  const end = new AbortController();
  const got: string[] = [];
  const listeners = ["uuid", "digits"].map((id) =>
    asking.listen(
      id,
      async (outcome) => {
        got.push(`${id} ${outcome.kind === "data" ? String(outcome.payload.type) : outcome.kind}`);
        return outcome.kind === "data" && outcome.payload.type === "vpn_config_processed";
      },
      end.signal,
    ),
  );
  const calls = [await next(), await next()];
  assert.deepEqual(calls.map((call) => call.at).sort(), ["api digits", "api uuid"]);
  const byUuid = calls.find((call) => call.at === "api uuid") as Call;
  calls.find((call) => call.at === "api digits")?.says(NAME);
  (await next("api digits")).says(NOTHING);
  (await next("api digits")).says(KEY);
  await listeners[1];
  end.abort();
  await listeners[0];
  await byUuid.letGo;
  assert.deepEqual(got, ["digits user_info", "digits empty", "digits vpn_config_processed"]);
});

test("a connection stands only with TLS and ends when it is let go", async () => {
  // A server that takes the connection and never says a word: what a network does that drops the handshake.
  const sockets: Socket[] = [];
  const server = createServer((socket) => void sockets.push(socket.on("error", () => {}).resume()));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const end = new AbortController();
  let connected = false;
  const asking = anchorFetch(
    "https://bell.a4e.ar/poll",
    { timeoutMs: LONG, maximumBytes: 1000, connected: () => (connected = true), signal: end.signal },
    { ip: "127.0.0.1", port: (server.address() as AddressInfo).port, name: "bell.a4e.ar" },
  );
  const rejected = assert.rejects(asking, { name: "AbortError" });
  await sleep(100);
  assert.equal(sockets.length, 1);
  assert.equal(connected, false, "a TCP connection alone is no connection to our server");
  const closed = new Promise<void>((resolve) => sockets[0].once("close", () => resolve()));
  end.abort();
  await rejected;
  await closed;
  await assert.rejects(anchorFetch("https://bell.a4e.ar/poll", { timeoutMs: LONG, maximumBytes: 1000, signal: end.signal }), { name: "AbortError" });
  server.close();
});
