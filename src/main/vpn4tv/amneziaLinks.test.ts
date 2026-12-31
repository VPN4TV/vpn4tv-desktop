import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { deflateSync } from "node:zlib";

import { parseSubscription } from "./parser";

// The samples of the server's side, with keys made for them: a link and the .conf the bridge has to get, "" for
// a link that is left out. The bridge itself has read every one.
const SAMPLES = JSON.parse(readFileSync(new URL("./testdata/awgLinks.json", import.meta.url), "utf8")) as Array<{
  name: string;
  uri: string;
  conf: string;
}>;
const VLESS = "vless://b831381d-6324-4d53-ad4f-8cda48b30811@203.0.113.7:443?security=tls&sni=example.com#Other";

for (const sample of SAMPLES) {
  test(`${sample.name}: alone, and as a line among others`, () => {
    const alone = parseSubscription(sample.uri);
    const among = parseSubscription(`${VLESS}\n${sample.uri}\n${VLESS.replace("#Other", "#Third")}\n`);
    const first = parseSubscription(`${sample.uri}\n${VLESS}\n`);
    if (sample.conf === "") {
      assert.equal(alone.length, 0);
      assert.deepEqual(among.map((one) => one.tag), ["Other", "Third"]);
      assert.deepEqual(first.map((one) => one.tag), ["Other"]);
      return;
    }
    assert.equal(alone.length, 1);
    assert.equal(alone[0]!.type, "wireguard");
    assert.equal(alone[0]!.awgIni, sample.conf);
    assert.deepEqual([among.length, among[1]!.awgIni], [3, sample.conf]);
    // A vpn:// line in front used to take the whole subscription.
    assert.deepEqual([first.length, first[0]!.awgIni], [2, sample.conf]);
  });
}

function amneziaVpn(root: unknown, length?: number): string {
  const json = Buffer.from(JSON.stringify(root));
  const head = Buffer.alloc(4);
  head.writeUInt32BE(length ?? json.length);
  return `vpn://${Buffer.concat([head, deflateSync(json)]).toString("base64url")}`;
}

const CONF = "[Interface]\nPrivateKey = yAnz5TF+lXXJte14tji3zlMNq+hd2rYUIgJBgB3fBmk=\nDNS = $PRIMARY_DNS, $SECONDARY_DNS\n\n[Peer]\nPublicKey = xTIBA5rboUvnH4htodjb6e697QjLERt1NAB4mZqp8Dg=\nEndpoint = 203.0.113.50:55424\n";
const container = (name: string, protocol: string, lastConfig: unknown) => ({
  container: name,
  [protocol]: { last_config: JSON.stringify(lastConfig) },
});

test("vpn:// of AmneziaVPN: the default container first, plain WireGuard too, a length that is only a hint", () => {
  const other = CONF.replace("203.0.113.50", "203.0.113.99");
  const root = {
    containers: [container("amnezia-awg", "awg", { config: other }), container("amnezia-wireguard", "wireguard", { config: CONF, mtu: 1280 })],
    defaultContainer: "amnezia-wireguard",
    description: "Home\nEndpoint = 1.2.3.4:5",
    dns1: "1.1.1.1",
  };
  const [parsed] = parseSubscription(amneziaVpn(root, 255));
  assert.equal(parsed!.server, "203.0.113.50");
  assert.equal(
    parsed!.awgIni,
    `# Home Endpoint = 1.2.3.4:5\n${CONF.replace("[Interface]\n", "[Interface]\nMTU = 1280\n").replace("$PRIMARY_DNS, $SECONDARY_DNS", "1.1.1.1, 149.112.112.112")}`,
  );
  // An MTU of the config itself stays.
  const own = CONF.replace("[Interface]\n", "[Interface]\nmtu = 1200\n");
  assert.match(parseSubscription(amneziaVpn({ containers: [container("a", "awg", { config: own, mtu: "1376" })], hostName: "h" }))[0]!.awgIni!, /^# h\n\[Interface\]\nmtu = 1200\n/u);
});

test("a vpn:// link that holds nothing for us is left out", () => {
  assert.deepEqual(parseSubscription(amneziaVpn({ containers: [] })), []);
  assert.deepEqual(parseSubscription("vpn://AAAA"), []);
  assert.deepEqual(parseSubscription(`vpn://${Buffer.from("no config at all, only text").toString("base64url")}`), []);
});
