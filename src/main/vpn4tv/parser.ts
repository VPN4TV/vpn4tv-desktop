// VPN4TV: TypeScript port of the subscription parser (Kotlin
// com.vpn4tv.app.converter.ProxyParser → Swift Library/Config/ProxyParser.swift
// → here). Turns proxy URIs / Xray JSON / sing-box JSON / base64 subscriptions
// / AmneziaVPN vpn:// payloads into ProxyConfig values.
//
// Transports sing-box cannot do natively (xhttp/splithttp, Outline SIP002 with
// a prefix, AmneziaWG) are flagged on the result; the generator turns them into
// socks→loopback outbounds and the core starts the embedded bridge.

import { domainToASCII } from "node:url";

import {
  amneziaVpnContent,
  awgLinkConfig,
  isAmneziaVpnLink,
  isAwgLink,
  looksLikeWgIni,
} from "./amneziaLinks";
import {
  B64,
  DIRECT_DNS_FALLBACK,
  type Json,
  arr,
  bare,
  bool,
  decodeName,
  hostAndPort,
  int,
  obj,
  objArr,
  parseJsonObject,
  parseProxyURI,
  percentDecode,
  portNumber,
} from "./support";

export interface ProxyConfig {
  tag: string;
  type: string;
  server: string;
  serverPort: number;
  /** sing-box outbound (empty for bridge-managed entries until the generator fills it in). */
  outbound: Json;
  /** xray-core outbound, for transports only xray speaks. */
  xrayOutbound?: Json;
  /** Original ss:// URI, for Outline's SIP002 prefix support. */
  outlineUrl?: string;
  /** Outline dynamic key (ssconf://). Resolved before every connect, because
   *  the provider rotates servers behind it — that is the whole point of it. */
  outlineDynamicUrl?: string;
  /** wg-quick / AmneziaWG INI. */
  awgIni?: string;
  /** TrustTunnel link (tt://): AdGuard's HTTP/2 + HTTP/3 protocol, run by the
   *  official client next to the daemon. The core decodes the link. */
  ttUrl?: string;
}

export interface SubscriptionDns {
  remoteDns: string;
  directDns: string;
}

/** Marker tag for a subscription that already is a full sing-box config. */
export const SINGBOX_PASSTHROUGH_TAG = "__singbox_passthrough__";

// Direct DNS defaults (Quad9 first — see the DnsProviders registry on mobile).

/** The text under the key; a number there is a text too («"ps": 12»). fallback for a missing value and for a JSON null. */
function text(source: Json | null | undefined, key: string, fallback = ""): string {
  const value = source?.[key];
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : fallback;
}

/** DNS carried by the last parsed Xray subscription; read by the generator. */
export let lastDns: SubscriptionDns = {
  remoteDns: "https://8.8.8.8/dns-query",
  directDns: DIRECT_DNS_FALLBACK,
};


/**
 * The flow for the core's VLESS, which takes "" and "xtls-rprx-vision" only. "xtls-rprx-vision-udp443" is Xray's
 * client-side form of the same Vision: Xray sends the server plain "xtls-rprx-vision" and only stops rejecting UDP to
 * port 443 (QUIC) inside the tunnel, which the core never rejects. Other services' keys carry it (support chat
 * 2026-11-17: «unsupported flow: xtls-rprx-vision-udp443»). The xray bridge keeps the original. As Android
 * ProxyParser.coreFlow.
 */
export function coreFlow(flow: string): string {
  return flow === "xtls-rprx-vision-udp443" ? "xtls-rprx-vision" : flow;
}

export function resetLastDns(): void {
  lastDns = { remoteDns: "https://8.8.8.8/dns-query", directDns: DIRECT_DNS_FALLBACK };
}

// Transports sing-box handles natively; anything else goes through xray.
const SINGBOX_TRANSPORTS = new Set(["tcp", "raw", "ws", "grpc", "http", "h2", "httpupgrade", "quic"]);

/** A transport's name as the rest of the parser knows it: lower case, "tcp" for none, "ws" for "websocket". */
function transportName(name: string | undefined): string {
  const low = bare(name ?? "").toLowerCase();
  return low === "" ? "tcp" : low === "websocket" ? "ws" : low;
}

/** "h2,http/1.1" taken apart, undefined for none: an empty name in the list fails the whole TLS handshake. */
function alpnList(list: string | undefined): string[] | undefined {
  const names = (list ?? "").split(",").filter((name) => name !== "");
  return names.length > 0 ? names : undefined;
}

/**
 * The uTLS fingerprint names the core knows, lower case: the core's own (common/tls/utls_client.go,
 * uTLSClientHelloID) and Xray's pinned names (xrayFingerprints there). A server whose fp is none of them is left out
 * with a line in the log; another fingerprint is never put in its place. The same list as KNOWN_FINGERPRINTS in the
 * Android app's ProxyParser.kt.
 */
const KNOWN_FINGERPRINTS = new Set(
  `chrome chrome_psk chrome_psk_shuffle chrome_padding_psk_shuffle chrome_pq chrome_pq_psk chrome133 hellochrome_133
  firefox hellofirefox_148 edge safari hellosafari_26_3 360 qq ios android random randomized hellofirefox_99
  hellofirefox_102 hellofirefox_105 hellofirefox_120 hellochrome_83 hellochrome_87 hellochrome_96 hellochrome_100
  hellochrome_102 hellochrome_106_shuffle hellochrome_120 hellochrome_131 helloios_13 helloios_14 helloedge_85
  helloedge_106 hellosafari_16_0 hello360_11_0 helloqq_11_1 hellogolang hellorandomized hellorandomizedalpn
  hellorandomizednoalpn hellofirefox_auto hellofirefox_55 hellofirefox_56 hellofirefox_63 hellofirefox_65
  hellochrome_auto hellochrome_58 hellochrome_62 hellochrome_70 hellochrome_72 helloios_auto helloios_11_1
  helloios_12_1 helloandroid_11_okhttp helloedge_auto hellosafari_auto hello360_auto hello360_7_5 helloqq_auto
  hellochrome_100_psk hellochrome_112_psk_shuf hellochrome_114_padding_psk_shuf hellochrome_115_pq
  hellochrome_115_pq_psk hellochrome_120_pq`.split(/\s+/u),
);

/** false for a server whose uTLS fingerprint the core does not know. An empty one is the core's own choice. */
export function knownFingerprint(proxy: ProxyConfig): boolean {
  const fingerprint = text(obj(obj(proxy.outbound, "tls"), "utls"), "fingerprint");
  if (fingerprint === "" || KNOWN_FINGERPRINTS.has(fingerprint.toLowerCase())) {
    return true;
  }
  console.warn(`vpn4tv: skipping '${proxy.tag}': uTLS fingerprint '${fingerprint}' is not supported`);
  return false;
}

const BASE64_URL = /^[A-Za-z0-9_-]{43}$/;
const SHORT_ID = /^([0-9a-fA-F]{2}){0,8}$/;

/**
 * A REALITY key the core and Xray take: the public key is 32 bytes in URL-safe
 * base64 without padding (43 characters), the short id is hex of at most 8
 * bytes. The core refuses anything else when it sets the server up, and a
 * start is all or nothing: one such server left a whole key dead ("initialize
 * outbound[3]: invalid public_key", Android report 3UAWQN, 2026-12-25: another
 * provider's placeholder entry with an empty key). As ProxyParser.usableRealityKey.
 */
export function usableRealityKey(publicKey: string, shortId: string): boolean {
  return BASE64_URL.test(publicKey) && SHORT_ID.test(shortId);
}

/**
 * The server's public key in Xray's REALITY settings. "password" is Xray's
 * newer name for it and wins over "publicKey", as in Xray itself
 * (REALITYConfig.Build): other providers' configs carry either.
 */
export function xrayRealityPublicKey(settings: Json | null | undefined): string {
  return text(settings, "password") || text(settings, "publicKey");
}

/** Whether the server's REALITY settings, its own or its Xray bridge's, are ones a start survives. */
export function usableReality(proxy: ProxyConfig): boolean {
  const own = obj(obj(proxy.outbound, "tls"), "reality");
  const stream = obj(proxy.xrayOutbound, "streamSettings");
  // Xray lowers the case of "security", and refuses REALITY without settings.
  const bridged = text(stream, "security").toLowerCase() === "reality" ? (obj(stream, "realitySettings") ?? {}) : null;
  const usable =
    (own === null || !bool(own, "enabled") || usableRealityKey(text(own, "public_key"), text(own, "short_id"))) &&
    (bridged === null || usableRealityKey(xrayRealityPublicKey(bridged), text(bridged, "shortId")));
  if (!usable) {
    console.warn(`vpn4tv: skipping '${proxy.tag}': its REALITY key or short id is not one the core takes`);
  }
  return usable;
}

/**
 * A server's name as DNS and TLS take it: a national one in its xn-- form, and without the characters nobody sees.
 * One seller hides a mark of the customer's in the address, 66 zero-width characters behind «.ru», and the lookup of
 * such a name finds nothing (report L6MX28, 2026-12-29); v2rayNG drops them too. A plain name comes back as it is.
 * As Android ProxyParser.asciiHost.
 */
export function asciiHost(name: string): string {
  if (/^[\x21-\x7e]*$/.test(name)) {
    return name;
  }
  const seen = name.replace(/\p{Cf}/gu, "").trim();
  return domainToASCII(seen) || seen;
}

/** Where a server's settings, the core's and Xray's, hold a name: the address, the name in TLS, the Host header. */
const NAME_FIELDS = new Set(["server", "address", "server_name", "serverName", "host", "Host"]);

/** asciiHost for every name in the server; its title stays. A ready config of the core is not ours to change. */
export function plainNames(proxy: ProxyConfig): ProxyConfig {
  if (proxy.type === "singbox") {
    return proxy;
  }
  const plain = (value: unknown): unknown =>
    typeof value === "string" ? asciiHost(value) : Array.isArray(value) ? value.map(plain) : value;
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(walk);
    } else if (node !== null && typeof node === "object") {
      const settings = node as Json;
      for (const [key, value] of Object.entries(settings)) {
        if (NAME_FIELDS.has(key) && (typeof value === "string" || Array.isArray(value))) {
          settings[key] = plain(value) as Json[string];
        } else {
          walk(value);
        }
      }
    }
  };
  walk(proxy.outbound);
  walk(proxy.xrayOutbound);
  const server = asciiHost(proxy.server);
  if (server === proxy.server) {
    return proxy;
  }
  // The bridges for Outline and AmneziaWG get their settings as text, the name among it.
  return {
    ...proxy,
    server,
    ...(proxy.outlineUrl === undefined ? {} : { outlineUrl: proxy.outlineUrl.replaceAll(proxy.server, server) }),
    ...(proxy.awgIni === undefined ? {} : { awgIni: proxy.awgIni.replaceAll(proxy.server, server) }),
  };
}

export function parseLine(line: string): ProxyConfig | null {
  let proxy: ProxyConfig | null;
  try {
    const parsed = parseAnyLine(line);
    proxy = parsed === null ? null : plainNames(parsed);
  } catch (error) {
    // One link that cannot be read is one server less, not the whole key (as on Android).
    console.warn(`vpn4tv: skipping a link that cannot be read: ${error instanceof Error ? error.name : "error"}`);
    return null;
  }
  return proxy !== null && knownFingerprint(proxy) && usableReality(proxy) ? proxy : null;
}

function parseAnyLine(line: string): ProxyConfig | null {
  const written = bare(line);
  if (written.length === 0 || written.startsWith("#") || written.startsWith("//")) {
    return null;
  }
  // A scheme has no case: "Vless://" is what a phone's keyboard makes of it.
  const value = written.replace(/^[^:]+:\/\//u, (scheme) => scheme.toLowerCase());
  if (value.startsWith("vless://")) return parseVless(value);
  if (value.startsWith("vmess://")) return parseVmess(value);
  if (value.startsWith("hysteria2://") || value.startsWith("hy2://")) return parseHysteria2(value);
  if (value.startsWith("trojan://")) return parseTrojan(value);
  if (value.startsWith("ss://")) return parseShadowsocks(value);
  if (value.startsWith("ssconf://")) return parseOutlineDynamicKey(value);
  if (value.startsWith("naive+https://") || value.startsWith("naive+quic://")) return parseNaive(value);
  if (value.startsWith("wg://")) return parseWgUri(value);
  if (isAwgLink(value)) return parseWgIni(awgLinkConfig(value) ?? "");
  if (isAmneziaVpnLink(value)) return parseAmneziaVpn(value)[0] ?? null;
  if (value.startsWith("tt://")) return parseTrustTunnel(value);
  return null;
}

/**
 * tt://?<base64url payload> — a binary structure the core decodes (the display
 * name lives inside it). Here the link is only recognised and carried; a short
 * fingerprint keeps several TrustTunnel keys apart in the list.
 */
/**
 * tt://?<base64url TLV>[#<label>] — the '?' is optional. The subscription
 * server may write a human label after '#'; only the part before it is the
 * key. Without a usable label a short fingerprint keeps several TrustTunnel
 * keys apart in the list.
 */
function parseTrustTunnel(uri: string): ProxyConfig | null {
  const body = uri.slice("tt://".length).replace(/^\?/u, "");
  const hash = body.indexOf("#");
  const payload = hash >= 0 ? body.slice(0, hash) : body;
  if (payload.length === 0 || !/^[A-Za-z0-9_=-]+$/u.test(payload)) {
    return null;
  }
  const label = hash >= 0 ? decodeLabel(body.slice(hash + 1)) : "";
  return {
    tag: label || `TrustTunnel ${payload.slice(-6)}`,
    type: "trusttunnel",
    server: "",
    serverPort: 0,
    outbound: {},
    // The bridge's decoder wants the bare TLV link, without the label.
    ttUrl: `tt://?${payload}`,
  };
}

/** A URL-encoded label, or "" if it is empty or does not decode. */
function decodeLabel(fragment: string): string {
  try {
    return decodeURIComponent(fragment).trim();
  } catch {
    return "";
  }
}

/**
 * VPN4TV: our own link — `vpn4tv://<base64url payload>`, optionally with a
 * `#name` fragment. The payload is whatever we would otherwise ask the user to
 * paste: a subscription URL, server links, or a config. base64url, because `+`
 * and `/` do not survive being put in a link.
 *
 * Returns null when this is not our link or the payload is not decodable, so
 * callers can fall through to the normal handling.
 */
export function decodeVpn4tvLink(content: string): string | null {
  const match = /^vpn4tv:\/\/([^#]*)/iu.exec(bare(content));
  const decoded = match === null ? undefined : B64.decodeToString(match[1])?.trim();
  // Base64 decoding never fails loudly, so check the result looks like content
  // we could actually use rather than accepting noise.
  return decoded?.includes("://") || decoded?.startsWith("{") ? decoded : null;
}

export function parseSubscription(content: string): ProxyConfig[] {
  return parseWholeSubscription(content).map(plainNames).filter(knownFingerprint).filter(usableReality);
}

function parseWholeSubscription(content: string): ProxyConfig[] {
  // Our own link carries the real payload; everything below works on that.
  const source = decodeVpn4tvLink(content) ?? content;
  const trimmed = bare(source);

  // AmneziaVPN vpn:// as the whole key. In a subscription, one line among others, it is read with
  // them below: taken here it hid every server after it.
  if (!/[\r\n]/u.test(trimmed) && (isAmneziaVpnLink(trimmed) || looksLikeAmneziaVpn(trimmed))) {
    const parsed = parseAmneziaVpn(isAmneziaVpnLink(trimmed) ? trimmed : `vpn://${trimmed}`);
    if (parsed.length > 0) {
      return parsed;
    }
  }

  // wg-quick / AmneziaWG INI
  if (looksLikeWgIni(trimmed)) {
    const config = parseWgIni(trimmed);
    return config ? [config] : [];
  }

  // JSON config (sing-box or Xray)
  if (trimmed.startsWith("{")) {
    const json = parseJsonObject(trimmed);
    if (json && json.outbounds !== undefined) {
      const inbounds = objArr(json, "inbounds");
      if (inbounds?.some((inbound) => text(inbound, "type") === "tun")) {
        // Already a native sing-box config — pass it through untouched.
        return [
          { tag: SINGBOX_PASSTHROUGH_TAG, type: "singbox", server: "", serverPort: 0, outbound: json },
        ];
      }
      return parseXrayConfig(json);
    }
  }

  // base64-wrapped subscription, else newline-separated URIs
  return plainList(source)
    .split(/[\r\n]+/)
    .map(parseLine)
    .filter((config): config is ProxyConfig => config !== null);
}

/**
 * The body of a subscription for putting other servers beside it: a list in
 * base64 is opened first. With a link after it the whole text reads as links,
 * and the list as one line that is none (2026-12-30).
 */
export function plainList(body: string): string {
  return tryBase64Subscription(body) ?? body;
}

function tryBase64Subscription(input: string): string | null {
  const trimmed = input.trim();
  if (trimmed.includes("://")) {
    return null;
  }
  const decoded = B64.decodeToString(trimmed);
  return decoded && decoded.includes("://") ? decoded : null;
}

// ---- VLESS ----

function parseVless(uri: string): ProxyConfig | null {
  const parsed = parseProxyURI(uri);
  if (!parsed?.user || !parsed.host) {
    return null;
  }
  const { host, name, query } = parsed;
  const port = parsed.port || 443;
  const security = query.security ?? "";
  const sni = query.sni ?? host;
  const flow = query.flow ?? "";
  const fingerprint = query.fp ?? "chrome";
  const alpn = alpnList(query.alpn);
  const transportType = transportName(query.type);

  if (!SINGBOX_TRANSPORTS.has(transportType)) {
    // xhttp/splithttp and friends → xray bridge
    return {
      tag: name,
      type: "vless",
      server: host,
      serverPort: port,
      outbound: {},
      xrayOutbound: buildXrayVlessOutbound({
        tag: name,
        uuid: parsed.user,
        host,
        port,
        security,
        sni,
        flow,
        fingerprint,
        publicKey: query.pbk ?? "",
        shortId: query.sid ?? "",
        spiderX: query.spx ?? "",
        transportType,
        query,
      }),
    };
  }

  const outbound: Json = {
    type: "vless",
    tag: name,
    server: host,
    server_port: port,
    uuid: parsed.user,
    packet_encoding: "xudp",
  };
  if (flow.length > 0) {
    outbound.flow = coreFlow(flow);
  }
  if (security === "tls" || security === "reality") {
    const tls: Json = { enabled: true, server_name: sni };
    if (alpn) {
      tls.alpn = alpn;
    }
    if (security === "reality") {
      tls.reality = { enabled: true, public_key: query.pbk ?? "", short_id: query.sid ?? "" };
    }
    tls.utls = { enabled: true, fingerprint };
    outbound.tls = tls;
  }
  putTransport(outbound, transportType, query);
  return { tag: name, type: "vless", server: host, serverPort: port, outbound };
}

// ---- HYSTERIA2 ----

function parseHysteria2(uri: string): ProxyConfig | null {
  const parsed = parseProxyURI(uri);
  if (!parsed?.user || !parsed.host) {
    return null;
  }
  const { host, name } = parsed;
  // No port, or a port part that does not parse, means 443.
  const ports = parseHysteria2Ports(parsed.portText) ?? { port: 443 };
  const tls: Json = { enabled: true, server_name: parsed.query.sni ?? host };
  if (parsed.query.insecure === "1") {
    tls.insecure = true;
  }
  const outbound: Json = {
    type: "hysteria2",
    tag: name,
    server: host,
    // A port list is port hopping: server_ports takes the place of server_port.
    ...(ports.serverPorts
      ? { server_ports: ports.serverPorts, hop_interval: "30s" }
      : { server_port: ports.port }),
    password: parsed.user,
    tls,
  };
  const obfs = parsed.query.obfs ?? "";
  if (obfs.length > 0) {
    outbound.obfs = { type: obfs, password: parsed.query["obfs-password"] ?? "" };
  }
  return { tag: name, type: "hysteria2", server: host, serverPort: ports.port, outbound };
}

/**
 * The port part of a Hysteria2 link: one port, or a port-hopping list such as
 * "8443,9443,20000-40000" (entries are ports or "start-end" ranges). A list, or
 * any range, also comes back as sing-box server_ports in the "start:end" form
 * the core requires — a lone port as "8443:8443", since sing-quic's ParsePorts
 * rejects an entry without ":" — and `port` is then the first port. null for
 * anything else (an empty entry, non-digits, a port outside 1..65535, a range
 * that runs backwards), so that no profile the core would reject comes out.
 */
function parseHysteria2Ports(text: string): { port: number; serverPorts?: string[] } | null {
  const ranges: [number, number][] = [];
  let range = false;
  for (const entry of text.split(",")) {
    const match = /^(\d+)(?:-(\d+))?$/u.exec(entry);
    if (match === null) {
      return null;
    }
    const start = Number(match[1]);
    const end = match[2] === undefined ? start : Number(match[2]);
    if (start < 1 || end > 65535 || start > end) {
      return null;
    }
    if (match[2] !== undefined) {
      range = true;
    }
    ranges.push([start, end]);
  }
  const port = ranges[0][0];
  if (ranges.length === 1 && !range) {
    return { port };
  }
  return { port, serverPorts: ranges.map(([start, end]) => `${start}:${end}`) };
}

// ---- TROJAN ----

function parseTrojan(uri: string): ProxyConfig | null {
  const parsed = parseProxyURI(uri);
  if (!parsed?.user || !parsed.host) {
    return null;
  }
  const { host, name, query } = parsed;
  const port = parsed.port || 443;
  const outbound: Json = {
    type: "trojan",
    tag: name,
    server: host,
    server_port: port,
    password: parsed.user,
  };
  if ((query.security ?? "tls") !== "none") {
    const tls: Json = { enabled: true, server_name: query.sni ?? host };
    const alpn = alpnList(query.alpn);
    if (alpn) {
      tls.alpn = alpn;
    }
    if (query.security === "reality") {
      tls.reality = { enabled: true, public_key: query.pbk ?? "", short_id: query.sid ?? "" };
      tls.utls = { enabled: true, fingerprint: query.fp ?? "chrome" };
    } else if (query.fp) {
      tls.utls = { enabled: true, fingerprint: query.fp };
    }
    outbound.tls = tls;
  }
  putTransport(outbound, transportName(query.type), query);
  return { tag: name, type: "trojan", server: host, serverPort: port, outbound };
}

// ---- NAIVE ----

/**
 * Outline dynamic access key. Nothing to resolve here — the URL is carried into
 * the profile and fetched at connect time, so a rotated server is picked up.
 */
function parseOutlineDynamicKey(value: string): ProxyConfig | null {
  const parsed = parseProxyURI(value);
  if (!parsed?.host) {
    return null;
  }
  return {
    tag: parsed.name,
    type: "shadowsocks",
    server: parsed.host,
    serverPort: 0,
    outbound: {},
    outlineDynamicUrl: `https://${value.split("#")[0].slice("ssconf://".length)}`,
  };
}

function parseNaive(uri: string): ProxyConfig | null {
  const isQuic = uri.startsWith("naive+quic://");
  const parsed = parseProxyURI(uri);
  if (!parsed?.host || !parsed.rawUser) {
    return null;
  }
  const separator = parsed.rawUser.indexOf(":");
  if (separator < 0) {
    return null;
  }
  const username = percentDecode(parsed.rawUser.slice(0, separator));
  const password = percentDecode(parsed.rawUser.slice(separator + 1));
  if (username.length === 0 || password.length === 0) {
    return null;
  }
  const { host, name } = parsed;
  const port = parsed.port || 443;
  const outbound: Json = {
    type: "naive",
    tag: name,
    server: host,
    server_port: port,
    username,
    password,
    tls: { enabled: true, server_name: parsed.query.sni ?? host },
  };
  if (isQuic) {
    outbound.quic = true;
  }
  // UDP inside the server's own connection, where the link says the server
  // takes it (uot=2, the version of sing-box's protocol). Without a word naive
  // carries TCP only (generator.ts carriesUdp).
  const uot = parsed.query.uot;
  if (uot === "1" || uot === "2") {
    outbound.udp_over_tcp = { enabled: true, version: Number(uot) };
  }
  return { tag: name, type: "naive", server: host, serverPort: port, outbound };
}

// ---- SHADOWSOCKS ----

function parseShadowsocks(uri: string): ProxyConfig | null {
  // ss://BASE64(method:password)@HOST:PORT/?params#NAME (SIP002), ss://method:password@HOST:PORT#NAME with both
  // percent-encoded (SIP022, the 2022 ciphers), or the old ss://BASE64(method:password@HOST:PORT)#NAME
  const parsed = parseProxyURI(uri);
  if (parsed === null) {
    return null;
  }
  let account: string | null;
  let { host, port } = parsed;
  if (parsed.user !== undefined) {
    // Base64 knows no ":", so one tells the plain form.
    account = parsed.user.includes(":") ? parsed.user : B64.decodeToString(parsed.user);
  } else {
    const whole = B64.decodeToString(uri.slice("ss://".length).split("#")[0].split("?")[0]);
    const at = whole?.lastIndexOf("@") ?? -1;
    const address = at < 0 ? null : hostAndPort(whole!.slice(at + 1).split("/")[0]);
    if (address === null) {
      return null;
    }
    account = whole!.slice(0, at);
    host = address.host;
    port = portNumber(address.portText);
  }
  const colon = account?.indexOf(":") ?? -1;
  if (account === null || colon < 0 || host === "") {
    return null;
  }
  const method = account.slice(0, colon);
  const password = account.slice(colon + 1);
  port ||= 443;
  const tag = parsed.name || host;
  const ssParams = parsed.query;
  const isOutline = (ssParams.prefix ?? "").length > 0 || ssParams.outline === "1";
  if (isOutline) {
    // SIP002 prefix — only the Outline bridge implements it.
    return { tag, type: "shadowsocks", server: host, serverPort: port, outbound: {}, outlineUrl: uri };
  }
  return {
    tag,
    type: "shadowsocks",
    server: host,
    serverPort: port,
    outbound: { type: "shadowsocks", tag, server: host, server_port: port, method, password },
  };
}

// ---- VMESS ----

function parseVmess(uri: string): ProxyConfig | null {
  // vmess://BASE64_JSON, by some with #NAME behind it
  const [encoded, ...fragment] = uri.slice("vmess://".length).split("#");
  const json = parseJsonObject(B64.decodeToString(encoded) ?? "");
  if (!json) {
    return null;
  }
  const host = text(json, "add");
  const uuid = text(json, "id");
  if (host.length === 0 || uuid.length === 0) {
    return null;
  }
  const port = portNumber(String(json.port ?? "")) || 443;
  const name = text(json, "ps") || decodeName(fragment.join("#")) || host;
  const net = transportName(text(json, "net"));
  const tlsMode = text(json, "tls");
  const outbound: Json = {
    type: "vmess",
    tag: name,
    server: host,
    server_port: port,
    uuid,
    security: text(json, "scy") || "auto",
    alter_id: int(json, "aid", 0),
  };
  if (tlsMode === "tls") {
    const tls: Json = { enabled: true, server_name: text(json, "sni", host) };
    const alpn = alpnList(text(json, "alpn"));
    if (alpn) {
      tls.alpn = alpn;
    }
    const fingerprint = text(json, "fp");
    if (fingerprint.length > 0) {
      tls.utls = { enabled: true, fingerprint };
    }
    outbound.tls = tls;
  }
  const params: Record<string, string> = {};
  const path = text(json, "path");
  if (path.length > 0) {
    params.path = path;
    // v2rayN writes the service of gRPC into "path".
    params.serviceName = path;
  }
  const headerHost = text(json, "host");
  if (headerHost.length > 0) {
    params.host = headerHost;
  }
  putTransport(outbound, net, params);
  return { tag: name, type: "vmess", server: host, serverPort: port, outbound };
}

// ---- AmneziaWG ----

function parseWgIni(ini: string): ProxyConfig | null {
  // wg-quick allows a comment behind a value.
  const endpoint = /^[ \t]*Endpoint[ \t]*=[ \t]*(\S+?):([0-9]+)[ \t]*(?:#.*)?$/im.exec(ini);
  if (!endpoint) {
    return null;
  }
  const server = plainAddress(endpoint[1]);
  const port = Number.parseInt(endpoint[2], 10);
  if (!Number.isFinite(port)) {
    return null;
  }
  let name = server;
  const comment = /^[ \t]*#[ \t]*(\S.*?)[ \t]*$/m.exec(ini);
  if (comment) {
    // 64 characters, counted whole: a flag is two of JavaScript's halves each.
    name = Array.from(comment[1]).slice(0, 64).join("");
  }
  return { tag: name, type: "wireguard", server, serverPort: port, outbound: {}, awgIni: ini };
}

/** An IPv6 address without the brackets somebody put it in. */
function plainAddress(address: string): string {
  return address.startsWith("[") && address.endsWith("]") ? address.slice(1, -1) : address;
}

function parseWgUri(uri: string): ProxyConfig | null {
  const parsed = parseProxyURI(uri);
  if (!parsed?.host) {
    return null;
  }
  const query = parsed.query;
  const privateKey = query.private_key;
  const peerPublicKey = query.peer_public_key;
  if (!privateKey || !peerPublicKey) {
    return null;
  }
  const name = parsed.name;
  const serverHost = plainAddress(query.server || parsed.host);
  const serverPort = portNumber(query.server_port ?? "") || parsed.port || 443;
  // "min-max", both or none. An empty parameter is none as well: "Jc = " stops the bridge.
  const pair = (value: string | undefined): string[] => {
    const parts = (value ?? "").split("-");
    return parts.length === 2 && !parts.includes("") ? parts : [];
  };
  const fakePackets = pair(query.fake_packets);
  const fakePacketSizes = pair(query.fake_packets_size);

  const lines = [
    `# ${name}`,
    "[Interface]",
    `PrivateKey = ${privateKey}`,
    `Address = ${query.local_address || "10.0.0.2/32"}`,
    "DNS = 8.8.8.8, 8.8.4.4",
    `MTU = ${query.mtu || "1420"}`,
  ];
  const optional: Array<[string, string | undefined]> = [
    ["Jc", query.awg_jc],
    ["Jmin", fakePackets[0]],
    ["Jmax", fakePackets[1]],
    ["S1", fakePacketSizes[0]],
    ["S2", fakePacketSizes[1]],
    ["H1", query.awg_h1],
    ["H2", query.awg_h2],
    ["H3", query.awg_h3],
    ["H4", query.awg_h4],
  ];
  for (const [key, value] of optional) {
    if (value !== undefined && value.length > 0) {
      lines.push(`${key} = ${value}`);
    }
  }
  lines.push("", "[Peer]", `PublicKey = ${peerPublicKey}`);
  if (query.pre_shared_key && query.pre_shared_key.length > 0) {
    lines.push(`PresharedKey = ${query.pre_shared_key}`);
  }
  lines.push("AllowedIPs = 0.0.0.0/0, ::/0", `Endpoint = ${serverHost.includes(":") ? `[${serverHost}]` : serverHost}:${serverPort}`, "PersistentKeepalive = 25", "");

  return {
    tag: name,
    type: "wireguard",
    server: serverHost,
    serverPort,
    outbound: {},
    awgIni: lines.join("\n"),
  };
}

// The body of a vpn:// link pasted without its scheme.
function looksLikeAmneziaVpn(text: string): boolean {
  if (text.includes("://") || text.length < 50) {
    return false;
  }
  if (!/^[A-Za-z0-9\-_=]+$/.test(text)) {
    return false;
  }
  return text.startsWith("AAA");
}

function parseAmneziaVpn(uri: string): ProxyConfig[] {
  const content = amneziaVpnContent(uri);
  if (content === null) {
    return [];
  }
  if ("config" in content) {
    const parsed = parseWgIni(content.config);
    return parsed ? [parsed] : [];
  }
  return parseXrayConfig(content.xray).map((config, index) => ({
    ...config,
    tag: index === 0 ? content.name : `${content.name} ${index + 1}`,
  }));
}

// ---- Xray JSON ----

/**
 * A DoH address the config takes as it is, with the usual port and path. The generator keeps the host alone, so one on
 * a port or path of its own never answered; ours, through the tunnel as well, does. As Android PLAIN_DOH.
 */
const PLAIN_DOH = /^https(?:\+local)?:\/\/([^/:?#[\]]+)(?::443)?(?:\/(?:dns-query\/?)?)?$/u;

/** The port of a server in Xray's JSON, a number or a text with one; 443 for anything that is no port. */
function xrayPort(server: Json | null | undefined): number {
  const port = int(server, "port", 443);
  return port >= 1 && port <= 65535 ? port : 443;
}

function parseXrayConfig(config: Json): ProxyConfig[] {
  const outbounds = objArr(config, "outbounds");
  if (!outbounds) {
    return [];
  }
  const results: ProxyConfig[] = [];

  const dnsServers = arr(obj(config, "dns"), "servers");
  if (dnsServers && dnsServers.length > 0) {
    let remoteDns = "https://8.8.8.8/dns-query";
    let directDns = DIRECT_DNS_FALLBACK;
    for (const server of dnsServers) {
      const host = typeof server === "string" ? PLAIN_DOH.exec(server)?.[1] : undefined;
      if (host !== undefined) {
        remoteDns = `https://${host}/dns-query`;
        break;
      }
    }
    for (const server of dnsServers) {
      if (typeof server === "string" && /^\d+\.\d+\.\d+\.\d+$/.test(server)) {
        directDns = server;
        break;
      }
    }
    lastDns = { remoteDns, directDns };
  }

  for (const outbound of outbounds) {
    const protocol = text(outbound, "protocol");
    const tag = text(outbound, "tag") || protocol;
    const settings = obj(outbound, "settings");
    if (!settings) {
      continue;
    }
    const stream = obj(outbound, "streamSettings");

    if (stream) {
      const network = transportName(text(stream, "network"));
      if (!SINGBOX_TRANSPORTS.has(network)) {
        const server = extractXrayServer(outbound);
        if (!server) {
          continue;
        }
        const xhttpPath = text(obj(stream, "xhttpSettings"), "path");
        if (!isXrayUrlSafe(server, xhttpPath)) {
          continue;
        }
        results.push({
          tag,
          type: protocol,
          server,
          serverPort: extractXrayPort(outbound),
          outbound: {},
          xrayOutbound: outbound,
        });
        continue;
      }
    }

    switch (protocol) {
      case "vless":
      case "vmess": {
        const vnext = objArr(settings, "vnext")?.[0];
        const user = objArr(vnext, "users")?.[0];
        if (!vnext || !user) {
          continue;
        }
        const server = plainAddress(text(vnext, "address"));
        const port = xrayPort(vnext);
        const singbox: Json = { type: protocol, tag, server, server_port: port, uuid: text(user, "id") };
        if (protocol === "vless") {
          const flow = text(user, "flow");
          if (flow.length > 0) {
            singbox.flow = coreFlow(flow);
          }
          singbox.packet_encoding = "xudp";
        } else {
          singbox.security = text(user, "security") || "auto";
          singbox.alter_id = int(user, "alterId", 0);
        }
        if (stream) {
          putXrayTls(singbox, stream);
          putXrayTransport(singbox, stream);
        }
        results.push({ tag, type: protocol, server, serverPort: port, outbound: singbox });
        break;
      }
      case "trojan": {
        const server = objArr(settings, "servers")?.[0];
        if (!server) {
          continue;
        }
        const address = plainAddress(text(server, "address"));
        const port = xrayPort(server);
        const singbox: Json = {
          type: "trojan",
          tag,
          server: address,
          server_port: port,
          password: text(server, "password"),
        };
        if (stream) {
          putXrayTls(singbox, stream);
          putXrayTransport(singbox, stream);
        }
        results.push({ tag, type: "trojan", server: address, serverPort: port, outbound: singbox });
        break;
      }
      case "shadowsocks": {
        const server = objArr(settings, "servers")?.[0];
        if (!server) {
          continue;
        }
        const address = plainAddress(text(server, "address"));
        const port = xrayPort(server);
        results.push({
          tag,
          type: "shadowsocks",
          server: address,
          serverPort: port,
          outbound: {
            type: "shadowsocks",
            tag,
            server: address,
            server_port: port,
            method: text(server, "method"),
            password: text(server, "password"),
          },
        });
        break;
      }
      default:
        break;
    }
  }
  return results;
}

interface XrayVlessInput {
  tag: string;
  uuid: string;
  host: string;
  port: number;
  security: string;
  sni: string;
  flow: string;
  fingerprint: string;
  publicKey: string;
  shortId: string;
  spiderX: string;
  transportType: string;
  query: Record<string, string>;
}

function buildXrayVlessOutbound(input: XrayVlessInput): Json {
  // Xray's own encryption of VLESS; other words ("auto") it refuses, and the server works without.
  const encryption = input.query.encryption ?? "";
  const user: Json = { id: input.uuid, encryption: encryption.startsWith("mlkem768x25519plus.") ? encryption : "none" };
  if (input.flow.length > 0) {
    user.flow = input.flow;
  }
  const stream: Json = { network: input.transportType };
  if (input.security === "tls") {
    stream.security = "tls";
    stream.tlsSettings = { serverName: input.sni, fingerprint: input.fingerprint };
  } else if (input.security === "reality") {
    stream.security = "reality";
    const reality: Json = {
      serverName: input.sni,
      fingerprint: input.fingerprint,
      publicKey: input.publicKey,
      shortId: input.shortId,
    };
    if (input.spiderX.length > 0) {
      reality.spiderX = input.spiderX;
    }
    stream.realitySettings = reality;
  }
  if (input.transportType === "xhttp" || input.transportType === "splithttp") {
    const xhttp: Json = {};
    for (const key of ["path", "host", "mode"] as const) {
      const value = input.query[key];
      if (value !== undefined) {
        xhttp[key] = value;
      }
    }
    // `extra` carries the rest of the transport settings — xmux above all, which
    // decides how many connections the client multiplexes over. xray-core
    // unmarshals it into the transport config itself and then re-applies host,
    // path and mode, so it is passed through as an object rather than merged
    // here. Dropping it, as we used to, silently ignored the provider's tuning.
    const extra = input.query.extra;
    if (extra !== undefined) {
      const parsed = parseJsonObject(extra);
      if (parsed !== null) {
        xhttp.extra = parsed;
      }
    }
    stream.xhttpSettings = xhttp;
  }
  return {
    tag: input.tag,
    protocol: "vless",
    settings: { vnext: [{ address: input.host, port: input.port, users: [user] }] },
    streamSettings: stream,
  };
}

function extractXrayServer(outbound: Json): string | null {
  const settings = obj(outbound, "settings");
  const entry = objArr(settings, "vnext")?.[0] ?? objArr(settings, "servers")?.[0];
  return plainAddress(text(entry, "address")) || null;
}

function extractXrayPort(outbound: Json): number {
  const settings = obj(outbound, "settings");
  const entry = objArr(settings, "vnext")?.[0] ?? objArr(settings, "servers")?.[0];
  return xrayPort(entry);
}

function isXrayUrlSafe(host: string, path: string): boolean {
  if (host.trim().length === 0) {
    return false;
  }
  const unsafe = (value: string) => /[\s\u0000-\u001F\u007F]/.test(value);
  if (unsafe(host) || unsafe(path)) {
    return false;
  }
  return path.length === 0 || path.startsWith("/");
}

function putXrayTls(target: Json, stream: Json): void {
  // Xray takes the word in any case.
  switch (text(stream, "security").toLowerCase()) {
    case "tls": {
      const settings = obj(stream, "tlsSettings") ?? {};
      const tls: Json = { enabled: true, server_name: text(settings, "serverName") };
      if (bool(settings, "allowInsecure")) {
        tls.insecure = true;
      }
      const fingerprint = text(settings, "fingerprint");
      if (fingerprint.length > 0) {
        tls.utls = { enabled: true, fingerprint };
      }
      const alpn = arr(settings, "alpn");
      if (alpn && alpn.length > 0) {
        tls.alpn = alpn;
      }
      target.tls = tls;
      break;
    }
    case "reality": {
      const settings = obj(stream, "realitySettings") ?? {};
      target.tls = {
        enabled: true,
        server_name: text(settings, "serverName"),
        reality: { enabled: true, public_key: xrayRealityPublicKey(settings), short_id: text(settings, "shortId") },
        utls: { enabled: true, fingerprint: text(settings, "fingerprint", "chrome") },
      };
      break;
    }
    default:
      break;
  }
}

function putXrayTransport(target: Json, stream: Json): void {
  switch (transportName(text(stream, "network"))) {
    case "ws": {
      const settings = obj(stream, "wsSettings");
      if (!settings) return;
      const transport: Json = { type: "ws" };
      const path = text(settings, "path");
      if (path.length > 0) {
        transport.path = path;
      }
      // "host" is Xray's newer place for it and wins over the header, as in Xray itself.
      const headerHost = text(settings, "host") || text(obj(settings, "headers"), "Host");
      if (headerHost.length > 0) {
        transport.headers = { Host: headerHost };
      }
      target.transport = transport;
      break;
    }
    case "grpc": {
      const settings = obj(stream, "grpcSettings");
      if (!settings) return;
      const transport: Json = { type: "grpc" };
      const serviceName = text(settings, "serviceName");
      if (serviceName.length > 0) {
        transport.service_name = serviceName;
      }
      target.transport = transport;
      break;
    }
    case "xhttp":
    case "splithttp": {
      const settings =
        obj(stream, "xhttpSettings") ?? obj(stream, "xHTTPSettings") ?? obj(stream, "splithttpSettings");
      if (!settings) return;
      const transport: Json = { type: "xhttp" };
      for (const key of ["path", "host", "mode"] as const) {
        const value = text(settings, key);
        if (value.length > 0) {
          transport[key] = value;
        }
      }
      target.transport = transport;
      break;
    }
    case "httpupgrade": {
      const settings = obj(stream, "httpupgradeSettings");
      if (!settings) return;
      const transport: Json = { type: "httpupgrade" };
      for (const key of ["path", "host"] as const) {
        const value = text(settings, key);
        if (value.length > 0) {
          transport[key] = value;
        }
      }
      target.transport = transport;
      break;
    }
    case "h2":
    case "http": {
      const settings = obj(stream, "httpSettings");
      if (!settings) return;
      const transport: Json = { type: "http" };
      const path = text(settings, "path");
      if (path.length > 0) {
        transport.path = path;
      }
      const host = arr(settings, "host");
      if (host) {
        transport.host = host;
      }
      target.transport = transport;
      break;
    }
    default:
      break;
  }
}

// ---- transport from URI params ----

function putTransport(target: Json, type: string, params: Record<string, string>): void {
  switch (type) {
    case "ws": {
      const transport: Json = { type: "ws" };
      if (params.host) {
        transport.headers = { Host: params.host };
      }
      if (params.path) {
        transport.path = params.path;
      }
      target.transport = transport;
      break;
    }
    case "grpc": {
      const transport: Json = { type: "grpc" };
      if (params.serviceName) {
        transport.service_name = params.serviceName;
      }
      target.transport = transport;
      break;
    }
    case "http":
    case "h2": {
      const transport: Json = { type: "http" };
      if (params.host) {
        transport.host = [params.host];
      }
      if (params.path) {
        transport.path = params.path;
      }
      target.transport = transport;
      break;
    }
    case "httpupgrade": {
      const transport: Json = { type: "httpupgrade" };
      if (params.host) {
        transport.host = params.host;
      }
      if (params.path) {
        transport.path = params.path;
      }
      target.transport = transport;
      break;
    }
    case "xhttp":
    case "splithttp": {
      const transport: Json = { type: "xhttp" };
      if (params.host) {
        transport.host = params.host;
      }
      if (params.path) {
        transport.path = params.path;
      }
      if (params.mode) {
        transport.mode = params.mode;
      }
      target.transport = transport;
      break;
    }
    default:
      break;
  }
}
