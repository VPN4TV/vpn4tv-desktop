// VPN4TV: the networks this computer is in, by what the system knows them by,
// for the rule «no VPN here» (quietNetworks.ts).

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";

import { isTunnel } from "./otherVpn";

export interface KnownNetwork {
  /** What the system keeps for this network alone. */
  id: string;
  name: string;
}

function output(file: string, given: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, given, { timeout: 8_000, windowsHide: true }, (error, text) => {
      if (error !== null) {
        reject(error);
      } else {
        resolve(text);
      }
    });
  });
}

export interface Gateway {
  device: string;
  address: string;
  mac: string;
}

/** /proc/net/route and /proc/net/arp: the router behind each device that has one. */
export function gatewaysOfLinux(routes: string, neighbours: string): Gateway[] {
  const rows = (text: string): string[][] =>
    text
      .split("\n")
      .slice(1)
      .map((line) => line.trim().split(/\s+/u));
  const macs = new Map(
    rows(neighbours)
      .filter((row) => row.length >= 6 && !/^(?:00:)+00$/u.test(row[3]))
      .map((row) => [`${row[5]} ${row[0]}`, row[3]]),
  );
  return rows(routes)
    .filter((row) => row[1] === "00000000" && row[7] === "00000000" && row[2] !== "00000000")
    .flatMap(([device, , gateway]) => {
      const bytes = (gateway.match(/../gu) ?? []).reverse().map((byte) => Number.parseInt(byte, 16));
      const mac = macs.get(`${device} ${bytes.join(".")}`);
      return mac === undefined ? [] : [{ device, address: bytes.join("."), mac }];
    });
}

/**
 * «nmcli -t -f UUID,TYPE,DEVICE,NAME connection show --active»: a colon in a
 * name is written «\:». The system has one connection for a cable wherever it is
 * plugged in, so a wired network is known by its router; where NetworkManager
 * looks after none of them, every network is.
 */
export function networksOfLinux(connections: string, gateways: readonly Gateway[]): KnownNetwork[] {
  const behind = (device: string): string | null => {
    const gateway = gateways.find((known) => known.device === device);
    return gateway === undefined ? null : `gateway:${gateway.mac}`;
  };
  const named = connections
    .split("\n")
    .map((line) => line.split(/(?<!\\):/u).map((part) => part.replaceAll("\\:", ":").replaceAll("\\\\", "\\")))
    .filter((row) => row.length >= 4 && /^(?:802-11-wireless|802-3-ethernet|gsm)$/u.test(row[1]) && row[2] !== "")
    .map(([uuid, type, device, name]) => ({ id: (type === "802-3-ethernet" ? behind(device) : null) ?? uuid, name }));
  return named.length > 0
    ? named
    : gateways.map(({ device, address, mac }) => ({ id: `gateway:${mac}`, name: `${device} · ${address}` }));
}

/**
 * The networks with a way out, as JSON: one object, or several. One that leads
 * nowhere («unidentified») is between this computer and its own virtual ones,
 * and is there wherever the computer goes.
 */
export const ASK_WINDOWS =
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8; " +
  "$out=@((Get-NetRoute -DestinationPrefix '0.0.0.0/0','::/0' -ErrorAction SilentlyContinue).InterfaceIndex); " +
  "Get-NetConnectionProfile | Where-Object { $out -contains $_.InterfaceIndex } | Select-Object InstanceID, Name, InterfaceAlias | ConvertTo-Json -Compress";

/**
 * Without the tunnels: ours would be a network of its own, and so would another
 * VPN, known by its adapter. Not by the name: a Wi-Fi may well be called «Home VPN».
 */
export function networksOfWindows(text: string): KnownNetwork[] {
  const parsed = JSON.parse(text.trim() === "" ? "[]" : text) as unknown;
  return (Array.isArray(parsed) ? parsed : [parsed]).flatMap((entry) => {
    const { InstanceID: id, Name: name, InterfaceAlias: device } = entry as Record<string, unknown>;
    const ours = [name, device].some((word) => typeof word === "string" && /sing-tun|^tun\d/iu.test(word));
    const another = typeof device === "string" && isTunnel("win32", device);
    return typeof id === "string" && typeof name === "string" && !ours && !another ? [{ id, name }] : [];
  });
}

/** «ipconfig getsummary en0» of macOS; Wi-Fi only, by its name. */
export function networkOfMac(text: string): KnownNetwork[] {
  const name = /^\s*SSID\s*:\s*(.+)$/mu.exec(text)?.[1].trim();
  return name === undefined || name.startsWith("<") ? [] : [{ id: `wifi:${name}`, name }];
}

export async function networksNow(): Promise<KnownNetwork[]> {
  try {
    switch (process.platform) {
      case "linux":
        return networksOfLinux(
          await output("nmcli", ["-t", "-f", "UUID,TYPE,DEVICE,NAME", "connection", "show", "--active"]).catch(() => ""),
          gatewaysOfLinux(await readFile("/proc/net/route", "utf-8"), await readFile("/proc/net/arp", "utf-8")),
        );
      case "win32":
        return networksOfWindows(
          await output("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ASK_WINDOWS]),
        );
      case "darwin":
        return networkOfMac(await output("/usr/sbin/ipconfig", ["getsummary", "en0"]));
      default:
        return [];
    }
  } catch {
    return [];
  }
}
