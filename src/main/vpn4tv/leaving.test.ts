import assert from "node:assert/strict";
import { test } from "node:test";

import { Leaving } from "./leaving";

function program(stop: () => Promise<unknown>, patience = 1_000) {
  const done: string[] = [];
  let over: () => void;
  const ended = new Promise<void>((resolve) => (over = resolve));
  const leaving = new Leaving({
    stop: async () => {
      done.push("stop");
      await stop();
      done.push("stopped");
    },
    hide: () => done.push("hide"),
    quit: () => {
      done.push("quit");
      over();
    },
    patience,
  });
  return { done, ended, leaving };
}

test("a person quits: the window goes at once, the VPN next, the program last", async () => {
  const { done, ended, leaving } = program(() => new Promise((resolve) => setTimeout(resolve, 20)));
  leaving.byUser();
  leaving.byUser();
  assert.deepEqual(done, ["hide", "stop"]);
  await ended;
  assert.deepEqual(done, ["hide", "stop", "stopped", "quit"]);
});

test("a service that fails or does not answer does not hold the program", async () => {
  const failed = program(() => Promise.reject(new Error("no service")));
  failed.leaving.byUser();
  await failed.ended;
  const silent = program(() => new Promise(() => {}), 30);
  silent.leaving.byUser();
  await silent.ended;
  assert.deepEqual(silent.done, ["hide", "stop", "quit"]);
});

test("the system's own Quit waits for the VPN, a second one and an update do not", async () => {
  const person = program(() => Promise.resolve());
  assert.equal(person.leaving.mayQuit(), false);
  await person.ended;
  assert.equal(person.leaving.mayQuit(), true);
  const update = program(() => Promise.resolve());
  update.leaving.handOver();
  assert.equal(update.leaving.mayQuit(), true);
  assert.deepEqual(update.done, []);
});
