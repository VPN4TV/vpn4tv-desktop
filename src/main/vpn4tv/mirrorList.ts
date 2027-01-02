// VPN4TV: more doors to our key server, for networks where api.vpn4tv.com and
// bell.a4e.ar are both closed.
//
// Their addresses are not in the app: a signed list of them lies in three
// places that nobody can close without closing much else (Firestore, jsDelivr,
// Google Storage), so a new door needs a line in the list and no release. The
// list holds only the doors beside the two the app knows by itself, which stay
// first. As Mirrors.kt on Android and MirrorList.cs of the new Windows program.

import { createPublicKey, verify } from "node:crypto";
import { isIPv4 } from "node:net";

import { asObject, str } from "./support";

/** One door. */
export interface Mirror {
  /** Stands in place of https://api.vpn4tv.com. */
  base: string;
  host: string;
  /** For a name that DNS does not find. */
  addresses: string[];
}

/** A list whose signature is good, data and signature as they came. */
export interface MirrorList {
  /** The newest list has the greatest. */
  number: number;
  mirrors: Mirror[];
  /** Where else the list is to be looked for. */
  places: string[];
  byReserve: boolean;
  data: string;
  signature: string;
}

/** The two keys a list may be signed with. The second one is for the day the first is lost or stolen. */
export interface MirrorKeys {
  main: string;
  reserve: string;
}

export const LIST_PLACES = [
  "https://firestore.googleapis.com/v1/projects/static-files-519114/databases/(default)/documents/m/list",
  // «fastly», not «cdn»: the latter may come from Cloudflare, where api.vpn4tv.com stands, and go with it.
  "https://fastly.jsdelivr.net/gh/VPN4TV/net-config@main/m.json",
  "https://storage.googleapis.com/static-files-519114/m.json",
];

export const LIST_KEYS: MirrorKeys = {
  main: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAETHzlY5G9NE59oHHHpB7wEtJxHRm/oppFbrUK5HFP6HzQWGbVgnpCWZKcfB6btyAyAB76XQbM+hA1G3kyIVOK4Q==",
  reserve: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEhip2aphLY/a1z3hG4AeBPYqDXWiars2ZR9A0W1fCWDR/qzkbIha6Pr2FctTveC+f4TZI0cbuWduye4778JbnNA==",
};

// The newest list on the day of the build, so that a fresh installation in a closed network has it at once. A script
// writes it before a release.
// mirror list: begin
export const BUILT_IN_DATA =
  "eyJzZXEiOjE3OTg0Njc3MDIsImhvc3RzIjpbeyJ1IjoiaHR0cHM6Ly9zdGF0aWMuYTRlLmFyIiwiaXAiOlsiMjEzLjEwOS4xNDcu" +
  "MzIiXX1dLCJsaXN0cyI6WyJodHRwczovL2ZpcmVzdG9yZS5nb29nbGVhcGlzLmNvbS92MS9wcm9qZWN0cy9zdGF0aWMtZmlsZXMt" +
  "NTE5MTE0L2RhdGFiYXNlcy8oZGVmYXVsdCkvZG9jdW1lbnRzL20vbGlzdCIsImh0dHBzOi8vZmFzdGx5LmpzZGVsaXZyLm5ldC9n" +
  "aC9WUE40VFYvbmV0LWNvbmZpZ0BtYWluL20uanNvbiIsImh0dHBzOi8vc3RvcmFnZS5nb29nbGVhcGlzLmNvbS9zdGF0aWMtZmls" +
  "ZXMtNTE5MTE0L20uanNvbiJdfQ";
export const BUILT_IN_SIGNATURE =
  "MEQCIDCRRp2z1ttlOXFkJZgSbbHNcW8mV-LvN8yFD3cLNfrSAiAwJ_JnyAKxJvvlBJZyAWboxpkK1Jzdf3WUZ4yQXt_8Fg";
// mirror list: end

const MAXIMUM_ITEMS = 50;

/** The file in whatever its place wraps it in: Firestore has it as a text inside a document, its quotes escaped. */
const ENVELOPE = /\{\\?"v\\?":1,\\?"d\\?":\\?"([\w-]+)\\?",\\?"s\\?":\\?"([\w-]+)\\?"\}/u;

export function findList(answer: string, keys = LIST_KEYS): MirrorList | null {
  const found = ENVELOPE.exec(answer);
  return found === null ? null : checkList(found[1], found[2], keys);
}

/** The list in [data] if [signature] is one of either key over its text as it stands; null otherwise. */
export function checkList(data: string, signature: string, keys = LIST_KEYS): MirrorList | null {
  const byReserve = !signed(data, signature, keys.main);
  if (byReserve && !signed(data, signature, keys.reserve)) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  return readList(asObject(parsed), byReserve, data, signature);
}

function signed(data: string, signature: string, key: string): boolean {
  if (data === "" || signature === "") {
    return false;
  }
  try {
    const publicKey = createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" });
    return verify("sha256", Buffer.from(data, "ascii"), { key: publicKey, dsaEncoding: "der" }, Buffer.from(signature, "base64url"));
  } catch {
    return false;
  }
}

/** What is not understood is passed over, one by one: a later server may write more than this app knows. */
function readList(list: Record<string, unknown> | null, byReserve: boolean, data: string, signature: string): MirrorList | null {
  if (list === null || typeof list.seq !== "number" || !Number.isSafeInteger(list.seq) || list.seq <= 0) {
    return null;
  }
  const mirrors: Mirror[] = [];
  for (const entry of Array.isArray(list.hosts) ? list.hosts.slice(0, MAXIMUM_ITEMS) : []) {
    const item = asObject(entry);
    const base = item === null ? null : baseOf(str(item, "u"));
    if (item !== null && base !== null) {
      mirrors.push({ base, host: new URL(base).hostname.toLowerCase(), addresses: texts(item.ip).filter((text) => isIPv4(text)) });
    }
  }
  return { number: list.seq, mirrors, places: texts(list.lists).filter((place) => linkOf(place) !== null), byReserve, data, signature };
}

function texts(value: unknown): string[] {
  return Array.isArray(value) ? value.slice(0, MAXIMUM_ITEMS).filter((text): text is string => typeof text === "string" && text !== "") : [];
}

/** An https address that is one, or null. */
function linkOf(text: string): URL | null {
  try {
    const link = new URL(text);
    return link.protocol === "https:" && link.hostname !== "" && link.username === "" && link.password === "" && link.hash === "" ? link : null;
  } catch {
    return null;
  }
}

/** The beginning of a door's addresses: a name, a port and a path if there are any, no slash at the end. */
function baseOf(text: string): string | null {
  const link = linkOf(text);
  return link === null || link.search !== "" ? null : text.replace(/\/+$/u, "");
}

/**
 * The list to go by, of the one the app has and those it has just received. The newest wins; but a list signed with the
 * reserve key wins over any of the main one, and once the app has one it takes no other: a stolen main key is taken back
 * so, whatever number its thief writes.
 */
export function chooseList(have: MirrorList | null, received: MirrorList[]): MirrorList | null {
  // The one the app has comes first and gives way to a higher number only: the same list again changes nothing.
  const all = [...(have === null ? [] : [have]), ...received];
  const reserve = all.filter((list) => list.byReserve);
  return (reserve.length > 0 ? reserve : all).reduce<MirrorList | null>(
    (best, list) => (best === null || list.number > best.number ? list : best),
    null,
  );
}

/** When the list may be asked for again: 10 minutes after a success; after a failure 30 s, twice as long each time, 10 minutes at most. */
export function listPauseMs(failures: number): number {
  return failures === 0 ? 600_000 : Math.min(30_000 * 2 ** Math.min(failures - 1, 10), 600_000);
}
