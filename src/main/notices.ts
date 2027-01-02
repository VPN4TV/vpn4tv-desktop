// VPN4TV: something to know beside the connection itself: what keeps the VPN from
// working though the app is well. One at a time, the gravest first, over the main
// screen. As Notices of the program for Windows and HomeNotice of the Apple ones.

import { BrowserWindow, powerMonitor, shell } from "electron";

import { VPN4TV_NOTICE } from "../shared/ipc";
import type { VPN4TVNotice } from "../shared/ipc";
import { ServiceStatus_Type } from "../shared/gen/daemon/started_service_pb";
import { ruleNetwork } from "./networkRule";
import { daemonState } from "./state";
import { proxyModeEnabled } from "./vpn4tv";
import { BUILT_IN_DATA, BUILT_IN_SIGNATURE, checkList } from "./vpn4tv/mirrorList";
import { otherVpns } from "./vpn4tv/otherVpn";

/** Another VPN that is being turned on needs a moment to lay its routes, and so does ours. */
const SETTLE_MILLISECONDS = 1_500;
/** The clock is mostly set by the computer itself, and another VPN goes without a word to this app. */
const AGAIN_MILLISECONDS = 20_000;

const closed = new Set<string>();
let leftOut: string[] = [];
let current: VPN4TVNotice | null = null;
let timer: NodeJS.Timeout | null = null;

export function currentNotice(): VPN4TVNotice | null {
  return current;
}

/** By a clock from before this app was made no certificate is good, so nothing opens, with the VPN or without it. */
function wrongDate(): boolean {
  const newest = checkList(BUILT_IN_DATA, BUILT_IN_SIGNATURE);
  return newest !== null && Date.now() < newest.number * 1000;
}

async function find(): Promise<VPN4TVNotice | null> {
  const on = daemonState.status === ServiceStatus_Type.STARTED;
  if (wrongDate() && !closed.has("clock")) {
    return { id: "clock", kind: "clock", names: [], settings: process.platform !== "linux" };
  }
  if (on && !proxyModeEnabled()) {
    const names = await otherVpns();
    const id = `vpn ${names.join(", ")}`;
    if (names.length > 0 && !closed.has(id)) {
      return { id, kind: "other-vpn", names, settings: process.platform !== "linux" };
    }
  }
  const here = ruleNetwork();
  if (!on && here !== null && !closed.has(`quiet ${here.id}`)) {
    return { id: `quiet ${here.id}`, kind: "quiet-network", names: [here.name], settings: false };
  }
  if (on && proxyModeEnabled() && !closed.has("proxy")) {
    return { id: "proxy", kind: "proxy", names: [], settings: false };
  }
  const left = `left out ${leftOut.join("\n")}`;
  if (leftOut.length > 0 && !closed.has(left)) {
    return { id: left, kind: "left-out", names: leftOut, settings: false };
  }
  return null;
}

export function lookForNotice(after = SETTLE_MILLISECONDS): void {
  if (timer !== null) {
    clearTimeout(timer);
  }
  timer = setTimeout(() => {
    timer = null;
    void find().then((found) => {
      if (found?.id !== current?.id) {
        current = found;
        for (const window of BrowserWindow.getAllWindows()) {
          if (!window.webContents.isDestroyed()) {
            window.webContents.send(VPN4TV_NOTICE, current);
          }
        }
      }
      if (found?.kind === "clock" || found?.kind === "other-vpn") {
        lookForNotice(AGAIN_MILLISECONDS);
      }
    });
  }, after);
  timer.unref();
}

/** The servers a start went without because of an error in them (outboundSkip.ts). */
export function noteServersLeftOut(tags: string[]): void {
  leftOut = [...tags].sort();
  lookForNotice();
}

export function closeNotice(id: string): void {
  closed.add(id);
  lookForNotice(0);
}

/** The page of the system settings where it is put right. */
export async function openNoticeSettings(kind: VPN4TVNotice["kind"]): Promise<void> {
  const pages =
    process.platform === "win32"
      ? { clock: "ms-settings:dateandtime", vpn: "ms-settings:network-vpn" }
      : {
          clock: "x-apple.systempreferences:com.apple.preference.datetime",
          vpn: "x-apple.systempreferences:com.apple.preference.network",
        };
  await shell.openExternal(kind === "clock" ? pages.clock : pages.vpn);
}

export function watchNotices(): void {
  let status = daemonState.status;
  daemonState.on("change", () => {
    // The delays of the servers come by it too, one after another: each would put the look off.
    if (daemonState.status !== status) {
      status = daemonState.status;
      lookForNotice();
    }
  });
  powerMonitor.on("resume", () => lookForNotice());
  lookForNotice();
}
