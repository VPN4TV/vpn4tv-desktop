// VPN4TV: the text of «Send to support» (supportReport.ts), without Electron so the unit tests can run it.
// The same rules as Android's SupportReport: what is taken out of a line, the parts, the code.

import { randomInt } from "node:crypto";
import type { networkInterfaces } from "node:os";

/** Without 0/O and 1/I: the Android and Apple apps' alphabet. */
export const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 6;
const MAX_LOG_CHARS = 400_000;

export function newCode(random: (max: number) => number = randomInt): string {
  let code = "";
  for (let index = 0; index < CODE_LENGTH; index++) {
    code += CODE_ALPHABET[random(CODE_ALPHABET.length)];
  }
  return code;
}

// ---- what goes

export const SECRET_LEFT_OUT = "(a line with a secret left out)";
const NO_LOG = "(no log: the VPN is off or the log is empty)";

const secretLine =
  /"(password|uuid|private_key|pre_shared_key|secret|short_id|public_key|auth|token|psk|reserved|obfs-password|auth_str)"\s*:/i;
const keyUri = /\b(vless|vmess|trojan|ss|ssr|ssconf|hy2|hysteria2?|tuic|naive\+https|tt|wg|awg|amneziawg|vpn|olcrtc|vpn4tv):\/\/\S+/gi;
const linkPath = /\b(https?:\/\/[^/\s"']+)[^\s"']*/gi;
const uuid = /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g;
// eslint-disable-next-line no-control-regex
const ansi = /\u001B\[[0-9;]*m/g;

/**
 * A line as it may leave the computer: null when it carries a secret field; keys, UUIDs, the paths of
 * links (a key's link holds its token) and the installation ID taken out. As Android's scrub.
 */
export function scrub(line: string, deviceId: string | null, home: string | null = null): string | null {
  if (secretLine.test(line)) {
    return null;
  }
  let text = line.replace(ansi, "");
  text = text.replace(keyUri, (_match, scheme: string) => `<${scheme} key>`);
  text = text.replace(linkPath, (_match, origin: string) => `${origin}/…`);
  text = text.replace(uuid, "<uuid>");
  if (deviceId !== null && deviceId.length >= 6) {
    text = text.split(deviceId).join("<device id>");
  }
  // The home folder carries the person's account name (C:\\Users\\<name>, /Users/<name>, /home/<name>).
  if (home !== null && home.length >= 4) {
    text = text.split(home).join("~");
  }
  return text;
}

export function part(name: string, text: string): string {
  return `===== ${name} =====\n${text}\n\n`;
}

/** The whole report: vpn4tv.json, app.txt, log.txt, as Android's body(). */
export function body(
  context: Record<string, unknown>,
  state: string[],
  log: string[],
  deviceId: string | null,
  home: string | null = null,
): string {
  const json: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(context)) {
    if (value !== null && value !== undefined) {
      json[key] = value;
    }
  }
  const appText = state.map((line) => scrub(line, deviceId, home) ?? SECRET_LEFT_OUT).join("\n");
  const lines = log
    .map((line) => scrub(line, deviceId, home))
    .filter((line): line is string => line !== null)
    .join("\n");
  const kept = lines.length > MAX_LOG_CHARS ? lines.slice(lines.length - MAX_LOG_CHARS) : lines;
  return part("vpn4tv.json", JSON.stringify(json)) + part("app.txt", appText) + part("log.txt", kept === "" ? NO_LOG : kept);
}

/** As Android's SupportReport.span: "5 min", "26 h 4 min". */
export function span(milliseconds: number): string {
  const minutes = Math.floor(Math.max(0, milliseconds) / 60_000);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** The interfaces that are up, by name and address family: no addresses (they can name the person). */
export function interfacesLine(interfaces: ReturnType<typeof networkInterfaces>): string {
  const described = Object.entries(interfaces)
    .filter(([, addresses]) => addresses !== undefined && addresses.some((address) => !address.internal))
    .map(([name, addresses]) => {
      const families = new Set((addresses ?? []).map((address) => address.family));
      return `${name} (${[...families].sort().join(", ")})`;
    });
  return `interfaces up: ${described.length === 0 ? "none" : described.join(", ")}`;
}

export function withoutAddresses(text: string): string {
  return text
    .replace(/(?<![0-9.])(?:[0-9]{1,3}\.){3}[0-9]{1,3}(?![0-9.])/g, "<address>")
    .replace(/(?<![0-9a-fA-F:])(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}(?![0-9a-fA-F:])/g, (match) =>
      match.endsWith(":") && !match.endsWith("::") ? match : "<address>",
    );
}
