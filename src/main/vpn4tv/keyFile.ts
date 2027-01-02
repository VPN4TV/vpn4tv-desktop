// VPN4TV: files keys are given out in: .conf of WireGuard and AmneziaWG, .vpn of
// Amnezia, and plain text. As KeyFile of the programs for Windows and the Mac.

import { readFile, stat } from "node:fs/promises";
import { basename, extname } from "node:path";

const KINDS = new Set([".conf", ".vpn", ".wg", ".awg", ".txt"]);
/** A key is a few kilobytes, a long list of servers a few hundred. */
const MOST = 4 << 20;

export const KEY_FILE_EXTENSIONS = [...KINDS].map((kind) => kind.slice(1));

/** A path to such a file, as opposed to a link or a switch of the command line. */
export function isKeyFile(path: string): boolean {
  return !path.includes("://") && !path.startsWith("-") && KINDS.has(extname(path).toLowerCase());
}

/** The name a file gives: a .conf has none of its own but that of the file. */
export function keyFileName(path: string, text: string): string {
  return /\[Interface\]/iu.test(text) ? basename(path, extname(path)) : "VPN4TV";
}

/** The name a link gives itself after «#»; a list of them has none of its own. */
export function nameOfLink(text: string): string {
  const hash = text.indexOf("#");
  if (hash === -1 || /\s/u.test(text)) {
    return "VPN4TV";
  }
  try {
    return decodeURIComponent(text.slice(hash + 1)).trim() || "VPN4TV";
  } catch {
    return "VPN4TV";
  }
}

export async function readKeyFile(path: string): Promise<{ name: string; text: string }> {
  if ((await stat(path)).size > MOST) {
    throw new Error("the file is too large");
  }
  const text = (await readFile(path, "utf-8")).trim();
  return { name: keyFileName(path, text), text };
}
