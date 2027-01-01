import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { test } from "node:test";

import {
  asksAgain,
  isNewApp,
  keysToMove,
  megabytes,
  NEW_APP_REQUIREMENT,
  readNewAppFeed,
  runsNewApp,
} from "./macMovePlan";
import { decodeVpn4tvLink } from "./parser";

test("an older Mac is not asked to move", () => {
  for (const version of ["13.0", "13.7.8", "14.6", "26.6.2"]) {
    assert.equal(runsNewApp(version), true, version);
  }
  for (const version of ["12.7.6", "11.0", "10.15.7", ""]) {
    assert.equal(runsNewApp(version), false, version);
  }
});

test("the new program's own feed is read, anything else is refused", () => {
  const sha256 = "AB".repeat(32);
  const feed = { version: "5.9.7", url: "https://bell.a4e.ar/VPN4TV-mac-5.9.7-59700.zip", size: 69693260, sha256, page: "https://vpn4tv.com", notes: {} };
  assert.deepEqual(readNewAppFeed(JSON.stringify(feed)), {
    version: "5.9.7",
    url: feed.url,
    size: 69693260,
    sha256: sha256.toLowerCase(),
  });
  // A page in place of the file, a link without protection, a missing sum.
  assert.throws(() => readNewAppFeed("<!DOCTYPE html>"));
  assert.throws(() => readNewAppFeed(JSON.stringify({ ...feed, url: "http://bell.a4e.ar/x.zip" })));
  assert.throws(() => readNewAppFeed(JSON.stringify({ ...feed, sha256: "" })));
  assert.throws(() => readNewAppFeed(JSON.stringify({ ...feed, size: 0 })));
});

test("the keys go over as our links, the one in use last", () => {
  const moved = keysToMove(
    [
      { id: "a", name: "VPN4TV", type: "remote", remoteUrl: "https://api.vpn4tv.com/configs/1/SECRET" },
      { id: "b", name: "Other", type: "remote", remoteUrl: "https://example.com/sub?x=1&y=ы" },
      { id: "c", name: "Pasted", type: "local" },
      { id: "d", name: "The same", type: "remote", remoteUrl: "https://example.com/sub?x=1&y=ы" },
    ],
    "a",
  );
  assert.deepEqual(moved.links.map(decodeVpn4tvLink), ["https://example.com/sub?x=1&y=ы", "https://api.vpn4tv.com/configs/1/SECRET"]);
  assert.deepEqual(moved.asText, ["Pasted"]);
  assert.deepEqual(keysToMove([], null), { links: [], asText: [] });
});

test("asked once a week, and never again once told so", () => {
  const now = Date.UTC(2027, 0, 10);
  const day = 24 * 3600 * 1000;
  assert.equal(asksAgain(null, false, now), true);
  assert.equal(asksAgain(now - 6 * day, false, now), false);
  assert.equal(asksAgain(now - 7 * day, false, now), true);
  // A clock that had run ahead does not silence it for good.
  assert.equal(asksAgain(now + 30 * day, false, now), true);
  assert.equal(asksAgain(null, true, now), false);
});

test("the program in Applications is known by its identifier", () => {
  assert.equal(isNewApp("com.vpn4tv.client.standalone"), true);
  assert.equal(isNewApp("com.vpn4tv.client"), true);
  assert.equal(isNewApp("com.vpn4tv.desktop"), false);
  assert.equal(isNewApp(""), false);
});

test("the download is counted in the person's language", () => {
  assert.match(megabytes(12_400_000, 69_693_260, "ru"), /^12 \/ 70\sМБ$/u);
  assert.match(megabytes(0, 69_693_260, "en"), /^0 \/ 70\sMB$/u);
});

// The real programs, where they are: a build of the new one and this one.
const build = process.env.VPN4TV_NEW_MAC_APP ?? "";
test("only the new program signed by the company passes", { skip: !existsSync(build) }, () => {
  const check = (app: string) =>
    execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", `-R${NEW_APP_REQUIREMENT}`, app], { stdio: "pipe" });
  check(build);
  assert.throws(() => check("/System/Applications/Calculator.app"));
  const old = "/Applications/VPN4TV Desktop.app";
  if (existsSync(old)) {
    assert.throws(() => check(old));
  }
});
