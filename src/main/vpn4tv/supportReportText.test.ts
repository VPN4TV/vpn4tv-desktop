import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CODE_ALPHABET,
  SECRET_LEFT_OUT,
  body,
  interfacesLine,
  newCode,
  scrub,
  span,
  withoutAddresses,
} from "./supportReportText";

test("a line with a secret field does not leave the computer", () => {
  assert.equal(scrub('  "password": "hunter2",', null), null);
  assert.equal(scrub('"private_key":"abc"', null), null);
});

test("keys, link paths, UUIDs, the installation ID and colours are taken out", () => {
  const id = "a1b2c3d4e5f6";
  assert.equal(
    scrub("import vless://5f0c@example.com:443?security=reality#DE11 failed", null),
    "import <vless key> failed",
  );
  assert.equal(
    scrub("GET https://api.vpn4tv.com/configs/123456/salt?x=1: 200", null),
    "GET https://api.vpn4tv.com/… 200",
  );
  assert.equal(scrub("naive+https://user:pass@host:443 dial", null), "<naive+https key> dial");
  assert.equal(scrub("session 123e4567-e89b-12d3-a456-426614174000 up", null), "session <uuid> up");
  assert.equal(scrub(`device ${id} started`, id), "device <device id> started");
  assert.equal(scrub("\u001B[31mERROR\u001B[0m dial tcp", null), "ERROR dial tcp");
});

test("the home folder, with the person's account name, becomes ~", () => {
  assert.equal(
    scrub("open C:\\Users\\ivan.petrov\\AppData\\Roaming\\VPN4TV\\x: denied", null, "C:\\Users\\ivan.petrov"),
    "open ~\\AppData\\Roaming\\VPN4TV\\x: denied",
  );
  assert.equal(scrub("/home/ivan/.config/VPN4TV", null, "/home/ivan"), "~/.config/VPN4TV");
});

test("the body has Android's three parts, in order, and a secret line in app.txt says it was left out", () => {
  const text = body(
    { kind: "user-report", code: "ABC234", core: null },
    ["vpn: started", '"token": "x"'],
    ["17:00:00 INFO a", '"uuid": "y"', "17:00:01 ERROR b"],
    null,
  );
  assert.deepEqual(
    [...text.matchAll(/^===== (.+) =====$/gm)].map((match) => match[1]),
    ["vpn4tv.json", "app.txt", "log.txt"],
  );
  const json = JSON.parse(text.split("===== vpn4tv.json =====\n")[1].split("\n")[0]);
  assert.deepEqual(json, { kind: "user-report", code: "ABC234" });
  assert.ok(text.includes(`vpn: started\n${SECRET_LEFT_OUT}\n`));
  assert.ok(text.includes("17:00:00 INFO a\n17:00:01 ERROR b\n"));
});

test("an empty log says why", () => {
  assert.ok(body({}, [], [], null).includes("===== log.txt =====\n(no log: the VPN is off or the log is empty)\n"));
});

test("the code is six characters of the shared alphabet", () => {
  for (let round = 0; round < 200; round++) {
    const code = newCode();
    assert.match(code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
  }
  let next = 0;
  assert.equal(newCode(() => next++), CODE_ALPHABET.slice(0, 6));
});

test("interfaces are named without their addresses", () => {
  const line = interfacesLine({
    lo0: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: null }],
    en0: [
      { address: "192.168.1.20", netmask: "255.255.255.0", family: "IPv4", mac: "aa:bb:cc:dd:ee:ff", internal: false, cidr: null },
      { address: "fe80::1", netmask: "ffff:ffff:ffff:ffff::", family: "IPv6", mac: "aa:bb:cc:dd:ee:ff", internal: false, cidr: null, scopeid: 4 },
    ],
    utun4: [{ address: "172.19.0.1", netmask: "255.255.255.252", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: null }],
  });
  assert.equal(line, "interfaces up: en0 (IPv4, IPv6), utun4 (IPv4)");
  assert.equal(interfacesLine({}), "interfaces up: none");
});

test("an error's words lose their addresses but keep the port", () => {
  assert.equal(
    withoutAddresses("connect ECONNREFUSED 203.0.113.9:443"),
    "connect ECONNREFUSED <address>:443",
  );
  assert.equal(withoutAddresses("connect EHOSTUNREACH 2001:db8::1 port 443"), "connect EHOSTUNREACH <address> port 443");
});

test("spans read as Android's", () => {
  assert.equal(span(30_000), "0 min");
  assert.equal(span(5 * 60_000), "5 min");
  assert.equal(span(3 * 3600_000 + 5 * 60_000), "3 h 5 min");
  assert.equal(span(50 * 3600_000), "50 h 0 min");
});
