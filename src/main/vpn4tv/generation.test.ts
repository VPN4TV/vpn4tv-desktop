// VPN4TV: the key server's generation signal (generation.ts). Run with
// scripts/test-converter.sh. As Android's GenerationWatchTest.

import assert from "node:assert/strict";
import { test } from "node:test";

import { type GenerationAnswer, GenerationWatch, generationOfHeader, parseGeneration } from "./generation";

/** Time by hand: tasks run when advance() reaches them, in order, and are awaited. */
class Clock {
  now = 0;
  private tasks: { at: number; action: () => void }[] = [];
  schedule = (delayMs: number, action: () => void): void => {
    this.tasks.push({ at: this.now + delayMs, action });
  };
  async advance(ms: number): Promise<void> {
    const until = this.now + ms;
    for (;;) {
      const due = this.tasks.filter((task) => task.at <= until).sort((a, b) => a.at - b.at)[0];
      if (due === undefined) {
        break;
      }
      this.tasks.splice(this.tasks.indexOf(due), 1);
      this.now = due.at;
      due.action();
      // The polls and refreshes are promises of resolved values: a few turns settle them.
      for (let turn = 0; turn < 20; turn++) {
        await Promise.resolve();
      }
    }
    this.now = until;
  }
}

function rig(spreadWait = 0) {
  const clock = new Clock();
  const state = {
    clock,
    server: { generation: 1, spreadMs: 120_000 } as GenerationAnswer | null,
    known: new Map<string, number>([["a", 1]]),
    comes: true,
    carried: null as number | null,
    asked: [] as number[],
    refreshed: [] as [string, number][],
  };
  const watch = new GenerationWatch({
    schedule: clock.schedule,
    random: (untilMs) => Math.min(spreadWait, untilMs),
    ask: async () => {
      state.asked.push(clock.now);
      return state.server;
    },
    known: () => new Map(state.known),
    refresh: async (id) => {
      state.refreshed.push([id, clock.now]);
      if (state.comes) {
        state.known.set(id, state.carried ?? state.server!.generation);
      }
      return state.comes;
    },
    pollMs: () => 240_000,
    now: () => clock.now,
  });
  return { ...state, state, watch };
}

test("generation: the answer is a number and a spread", () => {
  assert.deepEqual(parseGeneration("12\nspread=90\n"), { generation: 12, spreadMs: 90_000 });
  assert.deepEqual(parseGeneration("3"), { generation: 3, spreadMs: 120_000 });
  assert.deepEqual(parseGeneration("3\r\nspread=86400"), { generation: 3, spreadMs: 600_000 });
  assert.deepEqual(parseGeneration("3\nspread=-5"), { generation: 3, spreadMs: 120_000 });
});

test("generation: what is not a number is no answer", () => {
  for (const text of ["", "\n", "abc", "<html>", "-1", "1.5", "12 34", "9999999999999999999999", "spread=120"]) {
    assert.equal(parseGeneration(text), null, JSON.stringify(text));
  }
  assert.equal(generationOfHeader(" 7 "), 7);
  assert.equal(generationOfHeader(null), null);
  assert.equal(generationOfHeader("x"), null);
});

test("generation: the same number changes nothing", async () => {
  const { state, watch, clock } = rig();
  watch.start();
  await clock.advance(1_000_000);
  assert.equal(state.asked.length, 4);
  assert.deepEqual(state.refreshed, []);
});

test("generation: a greater number refreshes the key once, after a part of the spread", async () => {
  const { state, watch, clock } = rig(37_000);
  state.server = { generation: 2, spreadMs: 120_000 };
  watch.start();
  await clock.advance(1_000_000);
  assert.deepEqual(state.refreshed, [["a", 277_000]]);
  assert.equal(state.known.get("a"), 2);
});

test("generation: a smaller number and no answer change nothing", async () => {
  const { state, watch, clock } = rig();
  state.known.set("a", 5);
  state.server = { generation: 4, spreadMs: 120_000 };
  watch.start();
  await clock.advance(500_000);
  state.server = null;
  await clock.advance(500_000);
  assert.deepEqual(state.refreshed, []);
});

test("generation: a download that fails is tried again with a growing pause", async () => {
  const { state, watch, clock } = rig();
  state.comes = false;
  state.server = { generation: 2, spreadMs: 0 };
  watch.start();
  await clock.advance(3_600_000);
  assert.deepEqual(
    state.refreshed.map(([, at]) => at),
    [240_000, 480_000, 720_000, 1_200_000, 1_920_000],
  );
  state.comes = true;
  await clock.advance(400_000);
  assert.equal(state.refreshed.length, 6);
  await clock.advance(2_000_000);
  assert.equal(state.refreshed.length, 6);
});

test("generation: a refresh that came is not repeated for a key that still carries the old number", async () => {
  const { state, watch, clock } = rig();
  state.carried = 1;
  state.server = { generation: 2, spreadMs: 0 };
  watch.start();
  await clock.advance(2_000_000);
  assert.equal(state.refreshed.length, 1);
  state.server = { generation: 3, spreadMs: 0 };
  await clock.advance(300_000);
  assert.equal(state.refreshed.length, 2);
});

test("generation: each key of our server is refreshed; with no key that carries a number nobody is asked", async () => {
  const first = rig();
  first.state.known.set("b", 1);
  first.state.server = { generation: 2, spreadMs: 0 };
  first.watch.start();
  await first.clock.advance(300_000);
  assert.deepEqual(new Set(first.state.refreshed.map(([id]) => id)), new Set(["a", "b"]));

  const second = rig();
  second.state.known.clear();
  second.watch.start();
  await second.clock.advance(1_000_000);
  assert.deepEqual(second.state.asked, []);
});

test("generation: a refresh under way is not started again by the next poll", async () => {
  const { state, watch, clock } = rig(500_000);
  state.server = { generation: 2, spreadMs: 600_000 };
  watch.start();
  await clock.advance(700_000);
  assert.equal(state.refreshed.length, 0);
  await clock.advance(100_000);
  assert.equal(state.refreshed.length, 1);
});
