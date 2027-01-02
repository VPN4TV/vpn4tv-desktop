// VPN4TV: the record of the last connection (runRecord.ts) and the watch for an
// end nobody asked for (endWatch.ts). Run with scripts/test-converter.sh.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { EndWatch, type Running } from "./endWatch";
import { PREVIOUS_RUN_HEADER, RunRecord } from "./runRecord";
import { scrub } from "./supportReportText";

const sleep = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

test("a connection nobody ended is noticed, once", async () => {
  let state: Running = "off";
  let stop = 0;
  let ended = 0;
  const watch = new EndWatch({ running: () => state, stopRequestedAt: () => stop, ended: () => (ended += 1), patienceMs: 40 });
  const become = (next: Running): void => {
    state = next;
    watch.changed();
  };
  become("on");
  await sleep(100);
  assert.equal(ended, 0, "it goes on");
  // Back by itself within a moment: nothing to tell.
  become("off");
  await sleep(10);
  become("on");
  await sleep(80);
  assert.equal(ended, 0);
  become("off");
  await sleep(100);
  assert.equal(ended, 1, "it did not come back");
  watch.changed();
  await sleep(80);
  assert.equal(ended, 1, "once");
  // Somebody disconnects, also right after a fall.
  become("on");
  await sleep(5);
  stop = Date.now();
  become("off");
  await sleep(80);
  become("on");
  become("off");
  await sleep(5);
  stop = Date.now();
  await sleep(80);
  assert.equal(ended, 1, "disconnected");
  // A restart that takes long, and then fails.
  await sleep(5);
  become("on");
  become("starting");
  await sleep(100);
  assert.equal(ended, 1, "on its way");
  become("off");
  await sleep(100);
  assert.equal(ended, 2, "failed");
});

const folder = mkdtempSync(join(tmpdir(), "vpn4tv-run-"));
after(() => rmSync(folder, { recursive: true, force: true }));

test("the last connection is kept with how it ended", async () => {
  const MINUTE = 60_000;
  const world = { now: Date.UTC(2027, 0, 1, 12), booted: Date.UTC(2027, 0, 1, 9), since: 0, stop: 0, error: "", log: [] as string[] };
  const file = (name: string): string => (existsSync(join(folder, name)) ? readFileSync(join(folder, name), "utf8") : "");
  const create = (): RunRecord =>
    new RunRecord({
      directory: folder,
      version: "1.0.10",
      startedAt: async () => world.since,
      problems: async () => world.log,
      lastError: () => world.error,
      stopRequestedAt: () => world.stop,
      clean: (line) => scrub(line, "0123456789abcdef"),
      now: () => world.now,
      bootedAt: () => world.booted,
    });
  let app = create();
  assert.deepEqual(app.previous(), []);
  world.since = world.now;
  app.note("russia-direct: on");
  await app.take("on");
  assert.match(file("run.txt"), /^session began: 01-01 12:00:00 \(\d+\), app 1\.0\.10, process \d+\nwritten: .*\ndevice up since: 01-01 09:00:00 .*\nvpn: on, started at 01-01 12:00:00\n— the app's own lines —\n01-01 12:00:00 russia-direct: on\n/);
  world.log = ["WARN[0001] outbound/trojan[ONE]: https://site.example/secret failed", 'ERROR[0002] "password": "x"'];
  world.now += 5 * MINUTE;
  await app.tick();
  assert.match(file("run.txt"), /https:\/\/site\.example\/… failed/);
  assert.doesNotMatch(file("run.txt"), /password/);
  world.log.push("ERROR[0003] second");
  world.now += 5 * MINUTE;
  await app.tick();
  assert.equal(file("run.txt").split("WARN[0001]").length, 2, "each line once");
  // A restart of ours clears the log of the core: the lines stay, and the connection is the same.
  await app.take("stopping");
  world.log = [];
  await app.take("starting");
  await app.take("on");
  assert.match(file("run.txt"), /vpn: on, started at 01-01 12:00:00, again at 01-01 12:10:00/);
  world.log = ["WARN[0001] after the restart"];
  await app.tick();
  assert.match(file("run.txt"), /second\nWARN\[0001\] after the restart/);
  assert.equal(file("previous-run.txt"), "");
  assert.deepEqual(app.previous(), [], "nothing before the one that runs");

  // The app is there again, and the connection went on without it.
  app = create();
  world.now += MINUTE;
  await app.take("on");
  world.log.push("ERROR[0999] later");
  await app.tick();
  assert.match(file("run.txt"), /russia-direct: on[^]*second[^]*after the restart\nERROR\[0999\] later/);
  world.error = "tun:\n no such device";
  await app.take("failed");
  const last = app.previous();
  assert.equal(last[0], PREVIOUS_RUN_HEADER);
  assert.equal(last.at(-1), "— ended: the VPN was off. —");
  assert.ok(last.some((line) => line === "vpn: off, failed: tun: no such device at 01-01 12:11:00"), last.join("\n"));
  // The next one a good while later: another connection.
  world.now += 10 * MINUTE;
  world.since = world.now;
  world.log = [];
  await app.take("on");
  assert.match(file("previous-run.txt"), /— ended: the VPN was off\. —\n$/);
  assert.match(file("run.txt"), /\(none\)\n$/);
  assert.ok(app.previous().some((line) => line.includes("no such device")), "with the VPN up the one before");

  // The computer was switched off with the VPN on; the service brings it back.
  world.booted = world.now + 60 * MINUTE;
  world.now += 61 * MINUTE;
  world.since = world.now;
  app = create();
  await app.take("on");
  assert.match(file("previous-run.txt"), /— ended: the computer restarted with the VPN on\. Nothing changed after 01-01 12:21:00; it ended at some moment between then and this start, 1 h 1 min later\. —/);
  world.now += MINUTE;
  world.stop = world.now;
  await app.take("idle");
  assert.match(file("run.txt"), /vpn: off, stopped \(the user\) at 01-01 13:23:00/);
});
