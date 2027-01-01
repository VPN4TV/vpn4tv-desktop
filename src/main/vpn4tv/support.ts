// VPN4TV: small helpers shared by the parser and the generator — a TypeScript
// port of Library/Config/ConfigConverterSupport.swift (itself a port of the
// Kotlin original). Kept dependency-free so it can run in the main process, in
// tests, and (if ever needed) in the renderer.

export type Json = Record<string, unknown>;

/** The DNS outside the tunnel when a profile names none. */
export const DIRECT_DNS_FALLBACK = "9.9.9.9";
export const DIRECT_DNS_FALLBACK_2 = "149.112.112.112";

/**
 * The text without what nobody sees at its ends: spaces, a file's byte order mark, and the zero-width signs that come
 * along when a link is copied from a page. With one of them in front a server was lost.
 */
export function bare(text: string): string {
  return text.replace(/^[\s\uFEFF\u200B-\u200F\u2060]+|[\s\uFEFF\u200B-\u200F\u2060]+$/gu, "");
}

export const B64 = {
  /**
   * The text inside base64 of either alphabet, padded or not, on one line or many. null for what is no base64; bytes
   * that are no UTF-8 cost the characters they stand for, not the whole text.
   */
  decodeToString(input: string): string | null {
    const plain = input.replace(/[\s\uFEFF\u200B-\u200F\u2060]/gu, "").replace(/-/gu, "+").replace(/_/gu, "/").replace(/=+$/u, "");
    if (plain === "" || plain.length % 4 === 1 || /[^A-Za-z0-9+/]/u.test(plain)) {
      return null;
    }
    return Buffer.from(plain, "base64").toString("utf8");
  },
};

/**
 * A server link taken apart: scheme://user@host:port/?query#name. Hand-rolled instead of using URL: proxy links carry
 * raw UUIDs, base64 and passwords in the user part and non-ASCII in the name, which WHATWG URL mangles or rejects.
 *
 * The rules are the same in all our programs (Android ProxyLink, Apple ProxyURI), and the library of samples
 * (vpn4tv-key-samples) holds them to it:
 *  - "%D0%93" is decoded, a "%" that stands alone stays, a "+" is a plus everywhere;
 *  - the user ends at the last "@" before the query;
 *  - a port that is none (no number, 0, above 65535) is 443, `port` says 0 for it;
 *  - several colons without brackets are an IPv6 address without a port;
 *  - of a parameter given twice the first counts.
 */
export interface ParsedURI {
  /** The user part as it is written: naive and Shadowsocks cut it before they decode it. */
  rawUser?: string;
  user?: string;
  /** The address, an IPv6 one without its brackets; empty when there is none. */
  host: string;
  /** The port, 0 for none. */
  port: number;
  /** The port as written. Hysteria2 puts a port-hopping list there ("8443,9443,20000-40000"). */
  portText: string;
  /** What the link calls its server; the address when it says nothing. */
  name: string;
  query: Record<string, string>;
}

/** host, host:port, [ipv6] and [ipv6]:port in two; the port stays text. null for an unclosed bracket. */
export function hostAndPort(text: string): { host: string; portText: string } | null {
  if (text.startsWith("[")) {
    const close = text.indexOf("]");
    if (close < 0) {
      return null;
    }
    const rest = text.slice(close + 1);
    return { host: text.slice(1, close), portText: rest.startsWith(":") ? rest.slice(1) : "" };
  }
  const colon = text.indexOf(":");
  if (colon < 0 || colon !== text.lastIndexOf(":")) {
    return { host: text, portText: "" };
  }
  return { host: text.slice(0, colon), portText: text.slice(colon + 1) };
}

/** 1…65535, or 0 for anything else. */
export function portNumber(text: string): number {
  const port = /^[0-9]{1,9}$/u.test(text) ? Number(text) : 0;
  return port >= 1 && port <= 65535 ? port : 0;
}

/** Every run of "%XX" that is UTF-8, decoded; all the rest as it is written. */
export function percentDecode(text: string): string {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/gu, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

/** A server's name. Some providers encode it twice. */
export function decodeName(text: string): string {
  return percentDecode(percentDecode(text));
}

export function parseProxyURI(uri: string): ParsedURI | null {
  const start = uri.indexOf("://");
  if (start <= 0) {
    return null;
  }
  let rest = uri.slice(start + 3);
  const hash = rest.indexOf("#");
  const fragment = hash < 0 ? "" : rest.slice(hash + 1);
  if (hash >= 0) {
    rest = rest.slice(0, hash);
  }
  const query: Record<string, string> = Object.create(null) as Record<string, string>;
  const mark = rest.indexOf("?");
  if (mark >= 0) {
    for (const pair of rest.slice(mark + 1).split("&")) {
      if (pair === "") {
        continue;
      }
      const equals = pair.indexOf("=");
      const key = percentDecode(equals < 0 ? pair : pair.slice(0, equals));
      query[key] ??= equals < 0 ? "" : percentDecode(pair.slice(equals + 1));
    }
    rest = rest.slice(0, mark);
  }
  const at = rest.lastIndexOf("@");
  const rawUser = at < 0 ? undefined : rest.slice(0, at);
  const address = hostAndPort(rest.slice(at + 1).split("/")[0]) ?? { host: "", portText: "" };
  const host = percentDecode(address.host);
  return {
    rawUser,
    user: rawUser === undefined ? undefined : percentDecode(rawUser),
    host,
    port: portNumber(address.portText),
    portText: address.portText,
    name: decodeName(fragment) || host,
    query,
  };
}

// ---- typed accessors over parsed JSON (the Swift dictionary helpers) ----

export function asObject(value: unknown): Json | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;
}

export function str(source: Json | null | undefined, key: string, fallback = ""): string {
  const value = source?.[key];
  return typeof value === "string" ? value : fallback;
}

export function int(source: Json | null | undefined, key: string, fallback = 0): number {
  const value = source?.[key];
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  if (typeof value === "string") {
    const parsed = Number.parseInt(value, 10);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

export function bool(source: Json | null | undefined, key: string): boolean {
  return source?.[key] === true;
}

export function obj(source: Json | null | undefined, key: string): Json | null {
  return asObject(source?.[key]);
}

export function arr(source: Json | null | undefined, key: string): unknown[] | null {
  const value = source?.[key];
  return Array.isArray(value) ? value : null;
}

export function objArr(source: Json | null | undefined, key: string): Json[] | null {
  const value = arr(source, key);
  if (!value) {
    return null;
  }
  return value.map(asObject).filter((item): item is Json => item !== null);
}

export function parseJsonObject(text: string): Json | null {
  try {
    return asObject(JSON.parse(text));
  } catch {
    return null;
  }
}
