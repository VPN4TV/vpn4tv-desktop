// VPN4TV: another VPN that is on beside ours. Two at once get in each other's
// way, and that looks like «connected, but nothing opens». Only those that want
// all of the traffic: a network of a company that takes only its own addresses
// disturbs nobody; nor does the way some providers let people into the internet
// by (PPPoE), which looks like a VPN and is not one. As OtherVpn of the program
// for Windows and OtherVPN of the one for the Mac.

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";

/** An address of our tunnel (generator.ts): by it ours is known among the others. */
const OWN_ADDRESS = "172.19.0.1";

const KINDS =
  /vpn|wireguard|wintun|tunnel|tap-|openvpn|nordlynx|anyconnect|fortinet|forticlient|globalprotect|amnezia|zerotier|tailscale|sing-tun|xray|v2ray|hiddify|warp/iu;

/** What the systems give tunnels; not «ppp», nor the bridges of virtual machines. */
export function isTunnel(platform: NodeJS.Platform, name: string): boolean {
  if (platform === "win32") {
    return KINDS.test(name);
  }
  return /^(?:utun|ipsec|tun|tap|wg|awg|nordlynx|proton)\d*/u.test(name) || KINDS.test(name);
}

/** /proc/net/route of Linux: the interfaces with a way to everywhere, 0.0.0.0/0 or its two halves. */
export function takingAllLinux(table: string): string[] {
  return table
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/u))
    .filter((row) => row.length > 7 && everywhere(row[1], row[7]))
    .map((row) => row[0]);
}

/** The addresses there are written the other way round: «00000080» is 128.0.0.0. */
function everywhere(destination: string, mask: string): boolean {
  return (
    (mask === "00000000" && destination === "00000000") ||
    (mask === "00000080" && (destination === "00000000" || destination === "00000080"))
  );
}

/** «netstat -rn -f inet» of macOS. */
export function takingAllMac(table: string): string[] {
  return table
    .split("\n")
    .map((line) => line.trim().split(/\s+/u))
    .filter((row) => row.length >= 4 && /^(?:default|0\/1|128\.0\/1|128\/1)$/u.test(row[0]))
    .map((row) => row[3]);
}

/** «route print -4» of Windows: the addresses of the interfaces, whatever language the words are in. */
export function takingAllWindows(table: string): string[] {
  return table
    .split("\n")
    .map((line) => line.trim().split(/\s+/u))
    .filter(
      (row) =>
        row.length >= 5 &&
        ((row[0] === "0.0.0.0" && row[1] === "0.0.0.0") ||
          ((row[0] === "0.0.0.0" || row[0] === "128.0.0.0") && row[1] === "128.0.0.0")),
    )
    .map((row) => row[3]);
}

function output(file: string, given: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, given, { timeout: 5_000, windowsHide: true, maxBuffer: 4 << 20 }, (error, text) => {
      if (error !== null) {
        reject(error);
      } else {
        resolve(text);
      }
    });
  });
}

/** The interfaces of this computer with their IPv4 addresses. */
export type Interfaces = Record<string, string[]>;

function interfaces(): Interfaces {
  return Object.fromEntries(
    Object.entries(networkInterfaces()).map(([name, addresses]) => [
      name,
      (addresses ?? []).filter((entry) => entry.family === "IPv4").map((entry) => entry.address),
    ]),
  );
}

/** Of those that take everything the tunnels that are not ours, each once. */
export function others(platform: NodeJS.Platform, taking: string[], known: Interfaces): string[] {
  const names =
    platform === "win32"
      ? Object.keys(known).filter((name) => known[name].some((address) => taking.includes(address)))
      : taking;
  return [...new Set(names)]
    .filter((name) => isTunnel(platform, name) && !(known[name] ?? []).includes(OWN_ADDRESS))
    .sort();
}

export async function otherVpns(): Promise<string[]> {
  try {
    const known = interfaces();
    switch (process.platform) {
      case "linux":
        return others("linux", takingAllLinux(await readFile("/proc/net/route", "utf-8")), known);
      case "darwin":
        return others("darwin", takingAllMac(await output("/usr/sbin/netstat", ["-rn", "-f", "inet"])), known);
      case "win32":
        return others("win32", takingAllWindows(await output("route.exe", ["print", "-4"])), known);
      default:
        return [];
    }
  } catch {
    return [];
  }
}
