// VPN4TV: links that carry a whole AmneziaWG config.
//
//   awg://<base64url of the .conf>[#<name>]        our subscription, one line per server; amneziawg:// is the
//                                                  same link under the name Incy gives it
//   vpn://<base64url>[#<name>]                     AmneziaVPN: 4 bytes of length + zlib JSON; 3x-ui: the .conf itself
//
// The .conf goes to the bridge as it is, with every key of AmneziaWG 1.0 to 3.1: the version is in its keys, and
// this code never asks for it. The full description: awg-uri.md of the server's side.

import { inflateSync } from "node:zlib";

import { DIRECT_DNS_FALLBACK, DIRECT_DNS_FALLBACK_2, type Json, obj, objArr, parseJsonObject, str } from "./support";

const BASE64_BODY = /^[A-Za-z0-9+/_-]+={0,2}$/u;
const MAXIMUM_JSON_BYTES = 16 * 1024 * 1024;
const LINE_BREAKS_AND_CONTROLS = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/gu;

export function isAwgLink(line: string): boolean {
  return /^(awg|amneziawg):\/\//iu.test(line);
}

export function isAmneziaVpnLink(line: string): boolean {
  return /^vpn:\/\//iu.test(line);
}

export function looksLikeWgIni(text: string): boolean {
  const lower = text.toLowerCase();
  if (!lower.includes("[interface]") || !lower.includes("privatekey")) {
    return false;
  }
  return lower.includes("[peer]") || lower.includes("publickey");
}

/** The .conf of an awg:// link with the name of the server as its first line; null when it is not one. */
export function awgLinkConfig(uri: string): string | null {
  const link = splitLink(uri);
  return link === null ? null : plainConfig(link);
}

/** What a vpn:// link holds: a .conf for the bridge, or the Xray JSON of an xray container. */
export type AmneziaVpnContent = { config: string } | { xray: Json; name: string };

export function amneziaVpnContent(uri: string): AmneziaVpnContent | null {
  const link = splitLink(uri);
  if (link === null) {
    return null;
  }
  const root = amneziaJson(link.bytes);
  if (root === null) {
    const config = plainConfig(link);
    return config === null ? null : { config };
  }
  const name = oneLine(str(root, "description")) || oneLine(str(root, "hostName")) || "AmneziaVPN";
  const byDefault = str(root, "defaultContainer");
  const all = objArr(root, "containers") ?? [];
  const containers = [
    ...all.filter((container) => str(container, "container") === byDefault),
    ...all.filter((container) => str(container, "container") !== byDefault),
  ];
  for (const container of containers) {
    const protocol = obj(container, "awg") ?? obj(container, "wg") ?? obj(container, "wireguard");
    const lastConfig = parseJsonObject(str(protocol, "last_config"));
    const text = str(lastConfig, "config");
    if (text.length > 0) {
      const config = text
        .replaceAll("$PRIMARY_DNS", str(root, "dns1", DIRECT_DNS_FALLBACK))
        .replaceAll("$SECONDARY_DNS", str(root, "dns2", DIRECT_DNS_FALLBACK_2));
      return { config: named(withMtu(config, lastConfig?.mtu), name) };
    }
  }
  for (const container of containers) {
    const xray = parseJsonObject(str(obj(container, "xray"), "last_config"));
    if (xray !== null) {
      return { xray, name };
    }
  }
  return null;
}

/** A name in one line: a line break in it would bring a line of its own into the config, another Endpoint. */
function oneLine(name: string): string {
  return name.replace(LINE_BREAKS_AND_CONTROLS, " ").trim();
}

function named(config: string, name: string): string {
  return name === "" ? config : `# ${name}\n${config}`;
}

function splitLink(uri: string): { bytes: Buffer; name: string } | null {
  const rest = uri.trim().slice(uri.trim().indexOf("://") + 3);
  const hash = rest.indexOf("#");
  const body = (hash === -1 ? rest : rest.slice(0, hash)).trim();
  if (!BASE64_BODY.test(body) || body.replace(/=+$/u, "").length % 4 === 1) {
    return null;
  }
  let name = hash === -1 ? "" : rest.slice(hash + 1);
  try {
    name = decodeURIComponent(name);
  } catch {
    // Not UTF-8: the name stays as it is written.
  }
  return { bytes: Buffer.from(body.replace(/-/gu, "+").replace(/_/gu, "/"), "base64"), name: oneLine(name) };
}

/** The text, without a byte order mark: our line with the name goes in front of it. Null when it is not UTF-8. */
function utf8(bytes: Buffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function plainConfig(link: { bytes: Buffer; name: string }): string | null {
  const config = utf8(link.bytes);
  return config !== null && looksLikeWgIni(config) ? named(config, link.name) : null;
}

/** AmneziaVPN's JSON: after 4 bytes of its length (a hint only: 000000ff in some keys), or without compression. */
function amneziaJson(bytes: Buffer): Json | null {
  const length = bytes.length >= 5 ? bytes.readUInt32BE(0) : 0;
  if (length > 0 && length <= MAXIMUM_JSON_BYTES) {
    try {
      const inflated = inflateSync(bytes.subarray(4), { maxOutputLength: MAXIMUM_JSON_BYTES });
      return parseJsonObject(inflated.toString("utf8"));
    } catch {
      // Not compressed.
    }
  }
  const text = utf8(bytes);
  return text !== null && text.trimStart().startsWith("{") ? parseJsonObject(text) : null;
}

/** AmneziaVPN keeps the MTU beside the config. Without it the bridge takes 1420, and full packets break up. */
function withMtu(config: string, mtu: unknown): string {
  const value = String(mtu ?? "").trim();
  if (!/^\d{3,5}$/u.test(value) || /^[ \t]*MTU[ \t]*=/imu.test(config)) {
    return config;
  }
  return config.replace(/^([ \t]*\[Interface\][ \t]*)(\r?)$/imu, `$1$2\nMTU = ${value}$2`);
}
