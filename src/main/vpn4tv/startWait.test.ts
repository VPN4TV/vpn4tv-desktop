import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";

import { StartCancelled, StartWait } from "./startWait";

const never = <T>(): Promise<T> => new Promise<T>(() => {});

test("a stop ends the wait at once, whatever the work does", async () => {
  const source = new EventEmitter();
  const wait = new StartWait(source, "stop");
  const first = wait.for(never<string>());
  source.emit("stop");
  await assert.rejects(first, StartCancelled);
  // The next step of the same start is not begun for nothing, and a work that fails later is nobody's.
  await assert.rejects(wait.for(Promise.reject(new Error("too late"))), StartCancelled);
  wait.end();
});

test("without a stop the work's own answer and its own error come through", async () => {
  const source = new EventEmitter();
  const wait = new StartWait(source, "stop");
  assert.equal(await wait.for(Promise.resolve("names")), "names");
  await assert.rejects(wait.for(Promise.reject(new Error("no keys"))), /no keys/);
  wait.end();
  assert.equal(source.listenerCount("stop"), 0);
});

test("a stop is the business of the start it came in", async () => {
  const source = new EventEmitter();
  const first = new StartWait(source, "stop");
  source.emit("stop");
  first.end();
  const second = new StartWait(source, "stop");
  assert.equal(await second.for(Promise.resolve("names")), "names");
  second.end();
});
