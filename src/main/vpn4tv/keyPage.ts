// VPN4TV: the key pages of VPN Generator and its clones. What their customer is
// given instead of a key is a link to a page with instructions, with the key
// packed into the link itself: https://…/page.html?search=<data>,
// g19://open?search=<data>, g19://<data>, vgc://<data>, https://…/vgc://<data>.
// Taken for a subscription it gave a web page, and no key was added
// (2026-12-30). As Android's converter/KeyPage.kt and the server's own reading
// for what comes through the bot (modules/key-page.js there).
//
// <data> is base58 of a gzip or zlib stream of JSON: `subscription` (links; the
// provider renews what they give), `protocol0` (the main server, or several:
// VLESS Reality over TCP), `shadowsocks`, `wireguard`. The main server is not
// in the subscription, and a refresh takes everything anew from the address of
// the key. So the address stays the page's link, and every download reads it
// again and puts the two together (throughPage).

import { unzipSync } from "node:zlib";

import { parseSubscription, plainList } from "./parser";

export interface KeyPage {
  /** The link as it was given, without the words around it: the address of the key. */
  address: string;
  /** Null: the page holds nothing but `links`. */
  subscription: string | null;
  /** The page's own servers, as links the parser reads. */
  links: string[];
  /** «VPN_17_1700000000»: for a key whose subscription has no name of its own. */
  name: string | null;
}

type Json = Record<string, unknown>;

const DATA = "([1-9A-HJ-NP-Za-km-z]{60,})(?![A-Za-z0-9])";
const FORMS = [
  new RegExp(`[?&]search=${DATA}`, "u"),
  new RegExp(`(?<![A-Za-z0-9+.-])(?!https?:)[A-Za-z][A-Za-z0-9+.-]{1,20}://${DATA}`, "u"),
];

/** A usual key is some 660 characters, 640 bytes of JSON. The link comes from anybody: these end a «zip bomb». */
const MAX_DATA = 8000;
const MAX_JSON = 512 * 1024;

/** The key page `text` links to; null for everything else, which is read as before: a usual subscription may have ?search= too. */
export function readKeyPage(text: string | undefined): KeyPage | null {
  if (text === undefined || !text.includes("://")) {
    return null;
  }
  for (const form of FORMS) {
    const match = form.exec(text);
    const json = match === null ? null : decode(match[1]);
    if (match !== null && json !== null) {
      return pageOf(addressAround(text, match.index, match.index + match[0].length), json);
    }
  }
  return null;
}

/**
 * A pasted text as what is to be added: a key page with a subscription as its
 * address, one without as its servers, anything else as it is.
 */
export function unfoldKeyPage(text: string): string[] {
  const page = readKeyPage(text);
  if (page === null) {
    return [text];
  }
  return page.subscription === null ? page.links : [page.address];
}

/** What is fetched rather than read: a link to a subscription, a key page in any of its forms included. */
export function isKeyAddress(line: string): boolean {
  return /^https?:\/\/\S+$/iu.test(line) || (!/\s/u.test(line) && readKeyPage(line) !== null);
}

export interface KeyAnswer {
  body: string;
  headers: Headers;
  /** The name the page gives, for a key that is being added. */
  name?: string;
}

/**
 * The subscription of a key page with the page's own servers after its servers,
 * both every time: the main server is only in the page. While the key is being
 * added the page's servers do without a subscription that gives nothing, a
 * later refresh brings the rest. At a refresh they do not: the servers of the
 * subscription would go out of the key.
 */
export async function throughPage(
  page: KeyPage,
  adding: boolean,
  download: (link: string) => Promise<KeyAnswer>,
): Promise<KeyAnswer> {
  const name = adding ? (page.name ?? undefined) : undefined;
  const alone: KeyAnswer = { body: page.links.join("\n"), headers: new Headers(), name };
  if (page.subscription === null) {
    return alone;
  }
  const aloneWillDo = adding && page.links.length > 0;
  let answer: KeyAnswer;
  try {
    answer = await download(page.subscription);
  } catch (error) {
    if (!aloneWillDo) {
      throw error;
    }
    console.warn("vpn4tv: key page: its subscription did not answer, the servers of the page alone");
    return alone;
  }
  const own = parseSubscription(answer.body).length;
  if (own === 0) {
    return aloneWillDo ? alone : answer;
  }
  const both = [plainList(answer.body).trimEnd(), ...page.links].join("\n");
  // A subscription may be a whole config instead of a list: with links after it one of the two is lost. It stays as it is.
  const whole = parseSubscription(both).length === own + parseSubscription(alone.body).length;
  return { body: whole ? both : answer.body, headers: answer.headers, name };
}

/** The match with everything up to the nearest space or quote on both sides. */
function addressAround(text: string, start: number, end: number): string {
  const ends = /[\s"'<>]/u;
  let from = start;
  let to = end;
  while (from > 0 && !ends.test(text[from - 1])) {
    from -= 1;
  }
  while (to < text.length && !ends.test(text[to])) {
    to += 1;
  }
  return text.slice(from, to);
}

function decode(data: string): Json | null {
  if (data.length > MAX_DATA) {
    return null;
  }
  try {
    const json: unknown = JSON.parse(unzipSync(base58(data), { maxOutputLength: MAX_JSON }).toString("utf-8"));
    if (!isObject(json)) {
      return null;
    }
    return [json.subscription, json.protocol0, json.shadowsocks, json.wireguard].some((part) => part !== undefined && part !== null)
      ? json
      : null;
  } catch {
    return null;
  }
}

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58(text: string): Buffer {
  let number = 0n;
  for (const character of text) {
    number = number * 58n + BigInt(ALPHABET.indexOf(character));
  }
  // Packed data never begins with a zero byte, so none is lost here.
  const hex = number.toString(16);
  return Buffer.from(hex.length % 2 === 0 ? hex : `0${hex}`, "hex");
}

function pageOf(address: string, json: Json): KeyPage {
  const name = isObject(json.config) ? textOf(json.config, "name")?.slice(0, 60) : undefined;
  const label = name ?? "VPN Generator";
  return {
    address,
    subscription: many(json.subscription).find((link): link is string => typeof link === "string" && /^https:\/\/[^\s"'<>]+$/u.test(link)) ?? null,
    links: [...realities(json, label), ...shadowsocks(json, label), ...awg(json, label)],
    name: name ?? null,
  };
}

/** As the page itself does it: without the spare ones (fallback), by their priority. */
function realities(json: Json, label: string): string[] {
  const priority = (server: Json): number => (typeof server.priority === "number" ? server.priority : 0);
  return many(json.protocol0)
    .filter(isObject)
    .filter((server) => server.fallback !== true && textOf(server, "id") !== undefined)
    .sort((one, other) => priority(one) - priority(other))
    .flatMap((server) => {
      const endpoint = endpointOf(textOf(server, "address"), textOf(server, "port"));
      return endpoint === null ? [] : [{ server, endpoint }];
    })
    .map(({ server, endpoint }, index) => {
      const query = queryOf([
        ["security", "reality"],
        ["encryption", "none"],
        ["headerType", "none"],
        ["fp", "chrome"],
        ["type", "tcp"],
        ["flow", "xtls-rprx-vision"],
        ["pbk", textOf(server, "publicKey")],
        ["sni", textOf(server, "serverName")],
        ["sid", textOf(server, "shortId")],
      ]);
      const tag = index === 0 ? label : `${label} ${index + 1}`;
      return `vless://${encodeURIComponent(textOf(server, "id") ?? "")}@${endpoint}?${query}#${encodeURIComponent(tag)}`;
    });
}

function shadowsocks(json: Json, label: string): string[] {
  const server = json.shadowsocks;
  if (!isObject(server)) {
    return [];
  }
  const endpoint = endpointOf(textOf(server, "host"), textOf(server, "port"));
  const cipher = textOf(server, "cipher");
  const password = textOf(server, "password");
  if (endpoint === null || cipher === undefined || password === undefined) {
    return [];
  }
  // The first bytes of the connection, Outline's way: not trimmed, it may be spaces and control characters.
  const prefix = isObject(server.outline) && typeof server.outline.prefix === "string" ? server.outline.prefix : "";
  const query = prefix === "" ? "" : `?prefix=${encodeURIComponent(prefix)}`;
  return [`ss://${Buffer.from(`${cipher}:${password}`).toString("base64")}@${endpoint}${query}#${encodeURIComponent(`${label} SS`)}`];
}

/** WireGuard with AmneziaWG's disguise only: a plain one does not get through in Russia and would only litter the list. */
function awg(json: Json, label: string): string[] {
  const wireguard = json.wireguard;
  if (!isObject(wireguard) || !isObject(wireguard.Interface) || !isObject(wireguard.Peer)) {
    return [];
  }
  const own = wireguard.Interface;
  const peer = wireguard.Peer;
  const set = (key: string): string | undefined => textOf(own, key) ?? textOf(peer, key);
  const pair = (one: string, two: string): string | undefined => {
    const values = [set(one), set(two)];
    return values.includes(undefined) ? undefined : values.join("-");
  };
  // The words of our wg:// links (parser.ts, parseWgUri): the sizes go in pairs.
  const disguise: Array<[string, string | undefined]> = [
    ["awg_jc", set("Jc")],
    ["fake_packets", pair("Jmin", "Jmax")],
    ["fake_packets_size", pair("S1", "S2")],
    ["awg_h1", set("H1")],
    ["awg_h2", set("H2")],
    ["awg_h3", set("H3")],
    ["awg_h4", set("H4")],
  ];
  const privateKey = textOf(own, "PrivateKey");
  const publicKey = textOf(peer, "PublicKey");
  const at = textOf(peer, "Endpoint")?.split(":") ?? [];
  const endpoint = at.length === 2 ? endpointOf(at[0], at[1]) : null;
  if (endpoint === null || privateKey === undefined || publicKey === undefined || disguise.every(([, value]) => value === undefined)) {
    return [];
  }
  const query = queryOf([
    ["local_address", (textOf(own, "Address") ?? "").split(",").map((part) => part.trim()).join(",")],
    ["private_key", privateKey],
    ["peer_public_key", publicKey],
    ["server", at[0]],
    ["server_port", at[1]],
    ["pre_shared_key", textOf(peer, "PresharedKey")],
    ...disguise,
  ]);
  return [`wg://${endpoint}?${query}#${encodeURIComponent(`${label} AWG`)}`];
}

/** «host:port» that can stand in a link; null for anything a link would read as something else. */
function endpointOf(host: string | undefined, port: string | undefined): string | null {
  const number = Number(port);
  if (host === undefined || !/^[^\s/@?#%\\]+$/u.test(host) || !Number.isInteger(number) || number < 1 || number > 65535) {
    return null;
  }
  return host.includes(":") && !host.startsWith("[") ? `[${host}]:${number}` : `${host}:${number}`;
}

function queryOf(params: Array<[string, string | undefined]>): string {
  return params
    .filter((param): param is [string, string] => param[1] !== undefined)
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .join("&");
}

function many(value: unknown): unknown[] {
  return value === undefined || value === null ? [] : Array.isArray(value) ? value : [value];
}

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOf(json: Json, key: string): string | undefined {
  const value = json[key];
  if (typeof value !== "string" && typeof value !== "number") {
    return undefined;
  }
  const text = String(value).trim();
  return text === "" ? undefined : text;
}
