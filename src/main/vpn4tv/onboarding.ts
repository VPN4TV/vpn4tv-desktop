// VPN4TV: onboarding + subscription plumbing for the desktop client — a port of
// the Android AddProfileScreen flow and the Swift VPN4TVOnboardingViewModel.
//
// The user opens the Telegram bot (QR on screen, or the button) and the backend
// pushes the subscription back to us over a long poll keyed by two ids: a UUID
// (encoded in the QR / deep link) and a 10-digit code the user can type.
//
// The key itself is downloaded by keyDownload.ts, like every other key.

import { randomUUID, randomInt } from "node:crypto";

import { wholeFetch } from "./httpAnswer";
import { anchorFetch, anchorOf, isOwnServer, mirrorUrl, pathAtOurs } from "./infra";
import type { Mirrors } from "./mirrors";

export const TELEGRAM_BOT = "VPN4TV_Bot";

const MAXIMUM_ANSWER_BYTES = 16 * 1024 * 1024;

export interface DeviceIdentity {
  hwid: string;
  version: string;
}

/** Headers every subscription/poll request carries (x-device-os drives the backend). */
export function deviceHeaders(identity: DeviceIdentity): Record<string, string> {
  return {
    "x-hwid": identity.hwid,
    "x-device-os": "desktop",
    "x-ver-os": identity.version,
    // The app version in its own header: the backend decides what it may serve
    // from it (naive needs a client that sets route.default_domain_resolver,
    // xhttp one that passes the transport's extra through), and x-ver-os means
    // the OS version on Android, so it cannot carry both.
    "x-app-ver": identity.version,
    "User-Agent": `VPN4TV-Desktop/${identity.version}`,
  };
}

/** Stable per-install id: a UUID without hyphens, exactly like the mobile apps. */
export function newHwid(): string {
  return randomUUID().replace(/-/g, "");
}

/** 10-digit code the user can read out to the bot. */
export function newPairingCode(): string {
  let code = "";
  for (let index = 0; index < 10; index += 1) {
    code += String(randomInt(0, 10));
  }
  return code;
}

/** "D DDD DDD DDD" grouping for display. */
export function formatPairingCode(code: string): string {
  if (code.length !== 10) {
    return code;
  }
  return `${code[0]} ${code.slice(1, 4)} ${code.slice(4, 7)} ${code.slice(7)}`;
}

/**
 * "_v1-0-4": the app's version behind the id in the bot's link. The phone brings it to the bot, so support knows it
 * also where this computer never gets through to our server. The bot knows the id only if what follows it is exactly
 * this (parseStart of the head), so a version of another form is left out. As Android PlayBilling.appMark, which adds
 * Android's level.
 */
export function appMark(version: string): string {
  const numbers = /^(\d{1,2})\.(\d{1,2})\.(\d{1,3})(?!\d)/.exec(version);
  return numbers === null ? "" : `_v${numbers[1]}-${numbers[2]}-${numbers[3]}`;
}

/** https link for the QR (a phone camera opens the bot through t.me). */
export function telegramQRLink(uuid: string, version: string): string {
  return `https://telegram.me/${TELEGRAM_BOT}?start=${uuid}${appMark(version)}`;
}

/** tg:// deep link for the on-device button — opens the app, not a browser. */
export function telegramDeepLink(uuid: string, version: string): string {
  return `tg://resolve?domain=${TELEGRAM_BOT}&start=${uuid}${appMark(version)}`;
}

export type PollOutcome =
  | { kind: "data"; payload: Record<string, unknown> }
  /** Nothing for us yet. proxy: see telegramProxy; undefined when the answer was not one of our server. */
  | { kind: "empty"; proxy?: string | null }
  | { kind: "networkError" };

/**
 * Our proxy for Telegram, for those whose Telegram does not open without one: a tg:// link the server names in its
 * answer to a poll that brought nothing yet. None of it is in the program: when a proxy gets closed, the next answer
 * names another (until 1.0.4 one address was built in). Nothing but a proxy is taken from there. As Android TelegramProxy.
 */
export function telegramProxy(answer: Record<string, unknown>): string | null {
  const links = Array.isArray(answer.tg) ? (answer.tg as unknown[]) : [];
  const link = links.find((entry) => typeof entry === "string" && /^tg:\/\/(?:webproxy|proxy|socks)\?[!-~]+$/.test(entry));
  return typeof link === "string" ? link : null;
}

/**
 * A small question to our server (or to another one): at the mirror that let us
 * in last, the usual way, and then the mirror by its address, which survives DNS
 * blocking. Null when nobody answered.
 */
export async function resilientGet(
  url: string,
  headers: Record<string, string>,
  timeoutMs = 30_000,
  mirrors: Pick<Mirrors, "last" | "worked"> | null = null,
  by: { usual: typeof wholeFetch; anchor: typeof anchorFetch } = { usual: wholeFetch, anchor: anchorFetch },
): Promise<string | null> {
  const request = { headers, timeoutMs, maximumBytes: MAXIMUM_ANSWER_BYTES };
  const ways: [string, () => Promise<Response>][] = [];
  const rest = pathAtOurs(url);
  const door = rest === null ? null : (mirrors?.last() ?? null);
  if (rest !== null && door !== null) {
    const link = `${door.base}${rest}`;
    ways.push([link, () => by.usual(link, request)]);
    ways.push(...door.addresses.slice(0, 1).map((ip): [string, () => Promise<Response>] => [link, () => by.anchor(link, request, anchorOf(link, ip))]));
  }
  ways.push([url, () => by.usual(url, request)]);
  if (isOwnServer(url)) {
    ways.push([mirrorUrl(url), () => by.anchor(mirrorUrl(url), request)]);
  }
  for (const [link, way] of ways) {
    try {
      const response = await way();
      if (response.ok) {
        mirrors?.worked(link);
      }
      if (response.status < 500) {
        return await response.text();
      }
    } catch {
      // the next way
    }
  }
  return null;
}

/** The name of whoever has opened the bot with our code. It stands under «data», and at the top as the server sent it before. */
export function greetedName(payload: Record<string, unknown>): string {
  const person = typeof payload.data === "object" && payload.data !== null ? (payload.data as Record<string, unknown>) : payload;
  return [person.first_name, person.last_name].filter((part): part is string => typeof part === "string" && part.length > 0).join(" ");
}

/** What the server's answer to a poll says; null: none came. */
export function pollOutcome(body: string | null): PollOutcome {
  if (body === null) {
    return { kind: "networkError" };
  }
  // A page of the network's own (a login, a notice of the provider) is no answer of ours.
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return { kind: "networkError" };
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return { kind: "networkError" };
  }
  const record = payload as Record<string, unknown>;
  if (record.type === "timeout") {
    return { kind: "empty", proxy: telegramProxy(record) };
  }
  return { kind: "data", payload: record };
}

export interface SubscriptionUserInfo {
  upload?: number;
  download?: number;
  total?: number;
  expireEpochSec?: number;
}

/** "upload=N; download=N; total=N; expire=epoch" → fields. */
export function parseUserInfo(raw: string | null | undefined): SubscriptionUserInfo | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return undefined;
  }
  const values: Record<string, number> = {};
  for (const part of trimmed.split(";")) {
    const equals = part.indexOf("=");
    if (equals <= 0) {
      continue;
    }
    const key = part.slice(0, equals).trim().toLowerCase();
    const value = Number.parseInt(part.slice(equals + 1).trim(), 10);
    if (Number.isFinite(value)) {
      values[key] = value;
    }
  }
  if (Object.keys(values).length === 0) {
    return undefined;
  }
  return {
    upload: values.upload,
    download: values.download,
    total: values.total,
    expireEpochSec: values.expire,
  };
}

/** profile-title: plain UTF-8 or "base64:<base64>". */
export function decodeProfileTitle(raw: string | null | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return undefined;
  }
  if (!trimmed.toLowerCase().startsWith("base64:")) {
    return trimmed;
  }
  const decoded = Buffer.from(trimmed.slice("base64:".length).trim(), "base64").toString("utf8").trim();
  return decoded.length > 0 ? decoded : undefined;
}

/** profile-update-interval: whole hours; undefined for none or anything else. */
export function parseUpdateInterval(raw: string | null | undefined): number | undefined {
  if (!raw) {
    return undefined;
  }
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) ? value : undefined;
}

export function isExpired(info: SubscriptionUserInfo | undefined): boolean {
  if (!info?.expireEpochSec || info.expireEpochSec <= 0) {
    return false;
  }
  return info.expireEpochSec * 1000 < Date.now();
}
