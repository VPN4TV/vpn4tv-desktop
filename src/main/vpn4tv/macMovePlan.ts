// VPN4TV: the move to the new program for the Mac (macMove.ts), without the
// windows: who may move, what the new program's feed says, how the keys go
// over, and what the download has to prove before it is put in place.

import type { ProfileMetadata } from "../../shared/ipc";

/** The feed of the new program itself (its MacUpdateFeed.swift reads the same). */
export const NEW_APP_FEED = "https://bell.a4e.ar/vpn4tv-mac-update.json";
export const NEW_APP_PATH = "/Applications/VPN4TV.app";
export const NEW_APP_IDENTIFIER = "com.vpn4tv.client.standalone";
/** The same program from the App Store: a move to it has been made by hand. */
const STORE_APP_IDENTIFIER = "com.vpn4tv.client";
const COMPANY_TEAM = "M2U4H9KLPY";
const OLDEST_MACOS = 13;

/** The new program runs on macOS 13 and later; an older Mac stays here. */
export function runsNewApp(systemVersion: string): boolean {
  const major = Number.parseInt(systemVersion, 10);
  return Number.isInteger(major) && major >= OLDEST_MACOS;
}

export interface NewApp {
  version: string;
  url: string;
  size: number;
  sha256: string;
}

export function readNewAppFeed(text: string): NewApp {
  const feed = JSON.parse(text) as Record<string, unknown>;
  const { version, url, size, sha256 } = feed;
  if (
    typeof version !== "string" ||
    version === "" ||
    typeof url !== "string" ||
    !url.startsWith("https://") ||
    typeof size !== "number" ||
    size <= 0 ||
    typeof sha256 !== "string" ||
    !/^[0-9a-f]{64}$/iu.test(sha256)
  ) {
    throw new Error("the feed of the new program does not read");
  }
  return { version, url, size, sha256: sha256.toLowerCase() };
}

/** Whether the app in Applications is the new program already, whoever put it there. */
export function isNewApp(identifier: string): boolean {
  return identifier === NEW_APP_IDENTIFIER || identifier === STORE_APP_IDENTIFIER;
}

/**
 * What codesign has to confirm: the new program's identifier, Apple's chain of
 * a Developer ID and the company's team, as the new program asks of its own
 * updates (MacUpdateInstaller.swift).
 */
export const NEW_APP_REQUIREMENT =
  `=identifier "${NEW_APP_IDENTIFIER}" and anchor apple generic` +
  " and certificate 1[field.1.2.840.113635.100.6.2.6] exists" +
  " and certificate leaf[field.1.2.840.113635.100.6.1.13] exists" +
  ` and certificate leaf[subject.OU] = "${COMPANY_TEAM}"`;

export interface KeysToMove {
  /** vpn4tv:// links for the new program, the key in use last: it selects the last that comes. */
  links: string[];
  /** Keys that were pasted as text: only their config is kept here, they are added there again. */
  asText: string[];
}

export function keysToMove(
  profiles: readonly Pick<ProfileMetadata, "id" | "name" | "type" | "remoteUrl">[],
  selectedId: string | null,
): KeysToMove {
  const ordered = [
    ...profiles.filter((profile) => profile.id !== selectedId),
    ...profiles.filter((profile) => profile.id === selectedId),
  ];
  const links: string[] = [];
  const asText: string[] = [];
  for (const profile of ordered) {
    if (profile.type === "remote" && profile.remoteUrl) {
      const link = `vpn4tv://${Buffer.from(profile.remoteUrl).toString("base64url")}`;
      if (!links.includes(link)) {
        links.push(link);
      }
    } else {
      asText.push(profile.name);
    }
  }
  return { links, asText };
}

const WEEK = 7 * 24 * 3600 * 1000;

/** Asked at a launch once a week at most, and never again once told so. */
export function asksAgain(askedAt: number | null, never: boolean, now: number): boolean {
  return !never && (askedAt === null || Math.abs(now - askedAt) >= WEEK);
}

/** «12 / 70 MB», for the bar of the download. */
export function megabytes(received: number, size: number, locale: string): string {
  const format = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
  const unit = new Intl.NumberFormat(locale, { maximumFractionDigits: 0, style: "unit", unit: "megabyte" });
  return `${format.format(received / 1_000_000)} / ${unit.format(size / 1_000_000)}`;
}
