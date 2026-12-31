import assert from "node:assert/strict";
import { test } from "node:test";

import { crashReportText } from "./crashReportText";

const text = (name: string, content: string) => ({ name, content, isBinary: false });

test("a crash report never takes the connection's settings with it", () => {
  const sent = crashReportText(
    [
      text("metadata.json", '{"source":"Daemon","appVersion":"1.0.7"}'),
      text("configuration.json", '{"outbounds":[{"type":"vless","server":"203.0.113.7","uuid":"x"}]}'),
      text("config.json", "{}"),
      text("connections.json", "[]"),
      text("something-new.txt", "nobody looked at this yet"),
      text("go.log", "panic: boom\n\ngoroutine 1 [running]:\nmain.main()\n\t/src/main.go:12 +0x1d\n"),
      { name: "app.dmp", content: "", isBinary: true },
    ],
    null,
  );
  assert.equal(
    sent,
    [
      '===== metadata.json =====\n{"source":"Daemon","appVersion":"1.0.7"}\n',
      "===== go.log =====\npanic: boom\n\ngoroutine 1 [running]:\nmain.main()\n\t/src/main.go:12 +0x1d",
    ].join("\n"),
  );
  assert.doesNotMatch(sent, /203\.0\.113\.7|configuration|connections|nobody looked/u);
});

test("keys, link paths and the installation ID are taken out of the lines that go", () => {
  const deviceId = "0123456789abcdef";
  const sent = crashReportText(
    [
      text(
        "js.log",
        [
          "Error: cannot read vless://6f1c1c1e-0000-4000-8000-1234567890ab@203.0.113.7:443?security=reality#EE1",
          "    at fetch (https://api.example.org/configs/12345/a-secret-path)",
          `    device ${deviceId}`,
          '    {"password":"a secret"}',
          "    at load (C:\\Users\\Ivan\\AppData\\Roaming\\VPN4TV\\main.js:1:2)",
        ].join("\n"),
      ),
    ],
    deviceId,
    "C:\\Users\\Ivan",
  );
  assert.equal(
    sent,
    [
      "===== js.log =====",
      "Error: cannot read <vless key>",
      "    at fetch (https://api.example.org/…",
      "    device <device id>",
      "    at load (~\\AppData\\Roaming\\VPN4TV\\main.js:1:2)",
    ].join("\n"),
  );
});

test("a report with nothing to send gives no text", () => {
  assert.equal(crashReportText([text("configuration.json", "{}"), text("go.log", "")], null), "");
  assert.equal(crashReportText([], null), "");
});
