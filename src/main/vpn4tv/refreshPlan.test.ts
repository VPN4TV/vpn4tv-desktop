// VPN4TV: when the keys refresh themselves (refreshPlan.ts). Run with scripts/test-converter.sh.

import assert from "node:assert/strict";
import { test } from "node:test";

import { type PlannedKey, RefreshPlan } from "./refreshPlan";

const MINUTE = 60_000;
const NOW = 1_800_000_000_000;
const key = (id: string, minutesAgo: number | undefined, intervalMinutes = 60): PlannedKey => ({
  id,
  lastUpdated: minutesAgo === undefined ? undefined : NOW - minutesAgo * MINUTE,
  intervalMinutes,
});
const due = (plan: RefreshPlan, keys: PlannedKey[], now: number): string[] =>
  keys.filter((one) => plan.isDue(one, now)).map(({ id }) => id);

test("a key is due its interval after its last download, one never downloaded at once", () => {
  const plan = new RefreshPlan();
  assert.deepEqual(due(plan, [key("fresh", 10), key("old", 60), key("never", undefined)], NOW), ["old", "never"]);
  assert.equal(plan.wait([key("fresh", 10)], NOW), 50 * MINUTE);
  assert.equal(plan.wait([key("fresh", 10), key("old", 61)], NOW), 0);
  assert.equal(plan.wait([], NOW), null);
});

test("a try that failed is followed by a pause that grows", () => {
  const plan = new RefreshPlan();
  const old = [key("old", 90)];
  let now = NOW;
  for (const minutes of [1, 2, 5, 10, 30, 30]) {
    assert.deepEqual(due(plan, old, now), ["old"]);
    plan.failed("old", now);
    assert.deepEqual(due(plan, old, now), [], "not again at once");
    assert.equal(plan.wait(old, now), minutes * MINUTE);
    now += minutes * MINUTE;
  }
  plan.came("old");
  assert.equal(plan.wait(old, now), 0);
  plan.failed("old", now);
  assert.equal(plan.wait(old, now), MINUTE, "the pauses start over");
});

test("the pause of one key does not hold another", () => {
  const plan = new RefreshPlan();
  const both = [key("dead", 90), key("alive", 90)];
  plan.failed("dead", NOW);
  assert.deepEqual(due(plan, both, NOW), ["alive"]);
  assert.equal(plan.wait(both, NOW), 0);
});

test("a failed try of a key that is not due yet does not bring it forward", () => {
  const plan = new RefreshPlan();
  plan.failed("fresh", NOW);
  assert.equal(plan.wait([key("fresh", 10)], NOW), 50 * MINUTE);
});

test("each key counts its own interval: nothing due, nothing to wake for", () => {
  const plan = new RefreshPlan();
  const keys = [key("hourly", 10, 60), key("twice a day", 120, 720)];
  assert.deepEqual(due(plan, keys, NOW), []);
  assert.equal(plan.wait(keys, NOW), 50 * MINUTE);
});

test("a wait is never longer than an hour, whatever the interval", () => {
  assert.equal(new RefreshPlan().wait([key("monthly", 1, 60 * 24 * 30)], NOW), 60 * MINUTE);
});

test("a clock that was ahead and has been set right holds nothing back", () => {
  const DAY = 24 * 60 * MINUTE;
  const plan = new RefreshPlan();
  const old = key("old", 90);
  plan.failed("old", NOW + DAY);
  assert.equal(plan.isDue(old, NOW), true, "a try that failed a day from now");
  plan.failed("old", NOW);
  assert.equal(plan.isDue(old, NOW), false, "one that failed now does");
  assert.equal(plan.isDue(key("ahead", -24 * 60), NOW), true, "a download made a day from now");
  assert.equal(plan.wait([key("ahead", -24 * 60)], NOW), 0);
});
