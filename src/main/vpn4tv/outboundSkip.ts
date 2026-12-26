// VPN4TV: a start without the one server the core could not set up — a
// TypeScript port of bg/OutboundSkip from the Android client.
//
// The core builds every outbound of the config before it starts anything, and
// the first that fails ends the whole start: "initialize outbound[3]: invalid
// public_key" left a subscription of six servers dead because of one entry
// (Android report 3UAWQN, 2026-12-25: another provider's key with a placeholder
// server whose REALITY key was empty). The parser drops what it can tell in
// advance (usableReality in parser.ts); this is for the rest of that class,
// whatever the core refuses in one server: the start is tried again without it.

import { type Json, asObject, parseJsonObject, str } from "./support";

/** No more servers than this are left out of one start: beyond it the key itself is wrong, and the error is shown. */
export const MAX_SKIPPED = 8;

const INDEX = /initialize outbound\[(\d+)\]/;
const GROUPS = new Set(["selector", "urltest"]);
const NOT_SERVERS = new Set(["selector", "urltest", "direct", "block", "dns"]);

/** Which outbound of the config the core could not set up, by its error; null for any other error. */
export function failedOutboundIndex(message: string): number | null {
  const match = INDEX.exec(message);
  return match === null ? null : Number(match[1]);
}

/** The core's own words after "initialize outbound[N]: ", for a log line. */
export function refusalReason(message: string): string {
  const at = message.indexOf("]: ");
  return (at < 0 ? message : message.slice(at + 3)).slice(0, 160);
}

function remove(root: Json, tags: ReadonlySet<string>): string | null {
  const outbounds = root.outbounds;
  if (!Array.isArray(outbounds)) {
    return null;
  }
  const kept: unknown[] = [];
  let removed = 0;
  for (const entry of outbounds) {
    const outbound = asObject(entry);
    if (outbound === null) {
      continue;
    }
    const type = str(outbound, "type");
    if (tags.has(str(outbound, "tag")) && !NOT_SERVERS.has(type)) {
      removed++;
      continue;
    }
    if (GROUPS.has(type)) {
      const members = Array.isArray(outbound.outbounds) ? (outbound.outbounds as unknown[]) : [];
      const left = members.filter((member) => typeof member !== "string" || !tags.has(member));
      if (members.length > 0 && left.length === 0) {
        return null;
      }
      const group: Json = { ...outbound, outbounds: left };
      if (tags.has(str(outbound, "default"))) {
        delete group.default;
      }
      kept.push(group);
      continue;
    }
    kept.push(outbound);
  }
  if (removed === 0) {
    return JSON.stringify(root, null, 2);
  }
  return JSON.stringify({ ...root, outbounds: kept }, null, 2);
}

/**
 * The config without its outbound number `index`; null when that is no way
 * out: no such outbound, not a server (a group, direct), or the last server of
 * a group, since a start with nothing to go through is no start.
 */
export function withoutOutbound(config: string, index: number): { config: string; tag: string } | null {
  const root = parseJsonObject(config);
  const outbounds = root === null ? null : root.outbounds;
  if (root === null || !Array.isArray(outbounds)) {
    return null;
  }
  const failed = asObject(outbounds[index]);
  const tag = str(failed, "tag");
  if (failed === null || tag.length === 0 || NOT_SERVERS.has(str(failed, "type"))) {
    return null;
  }
  const without = remove(root, new Set([tag]));
  return without === null ? null : { config: without, tag };
}

/**
 * Hand `config` to `start`; when the core refuses one server, once more
 * without it, and so on up to MAX_SKIPPED. Any other error, or one that
 * leaves no way out, is thrown as it came. `onSkip` hears each server left out.
 */
export async function startSkippingRefused(
  config: string,
  start: (content: string) => Promise<void>,
  errorText: (error: unknown) => string,
  onSkip: (tag: string, reason: string) => void,
): Promise<void> {
  let attempt = config;
  for (let skipped = 0; ; skipped++) {
    try {
      await start(attempt);
      return;
    } catch (error) {
      const message = errorText(error);
      const index = failedOutboundIndex(message);
      const next = index === null || skipped >= MAX_SKIPPED ? null : withoutOutbound(attempt, index);
      if (next === null) {
        throw error;
      }
      onSkip(next.tag, refusalReason(message));
      attempt = next.config;
    }
  }
}
