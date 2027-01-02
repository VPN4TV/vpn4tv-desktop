// VPN4TV: «Send to support» on the Logs screen, as on Android (SupportReport.kt) and the Apple apps
// (ReportUploader.sendUserReport): one report and one set of steps everywhere, so support and its
// assistant read every client's report the same way.
//
// The log as the screen has it and the state of this computer go to bell.a4e.ar/crash as a report of
// the kind "user-report", under a short code the customer gives to support. The body is in
// "===== name =====" parts (vpn4tv.json, app.txt, log.txt), which the analyzer on bell reads; keys,
// links' paths, UUIDs and the installation ID are taken out. When the receiver cannot be reached the
// report is kept and goes by itself at the next start or stop of the VPN and at the next launch; the
// code is shown either way.

import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, networkInterfaces, release, uptime } from "node:os";
import { join } from "node:path";

import { app } from "electron";

import { ServiceStatus_Type } from "../../shared/gen/daemon/started_service_pb";
import { keyLines, serviceLogLines } from "../appLog";
import { desktopService } from "../daemon";
import * as appReports from "../appReports";
import { otherDoors } from "../keyServer";
import * as reports from "../reports";
import { previousRun } from "../session";
import { daemonState } from "../state";
import {
  allThroughVpnEnabled,
  autoConnectEnabled,
  fakeDnsEnabled,
  hwid,
  lanBypassEnabled,
  perAppProxy,
} from "./index";
import { body, interfacesLine, newCode, span, withoutAddresses } from "./supportReportText";

const RECEIVER_URL = "https://bell.a4e.ar/crash";
const KIND = "user-report";
const MAX_LOG_LINES = 20_000;
const ATTEMPT_MILLISECONDS = 20_000;
const KEPT_FILES = 3;
const KEPT_MILLISECONDS = 7 * 24 * 3600 * 1000;
const RECENT_CRASHES_MILLISECONDS = 7 * 24 * 3600 * 1000;

export type SupportReportOutcome = "sent" | "saved" | "failed";

export interface SupportReportResult {
  code: string;
  outcome: SupportReportOutcome;
}

function client(): string {
  return `desktop-${process.platform}-${process.arch}`;
}

function osLine(): string {
  return `${process.platform} ${process.getSystemVersion?.() ?? release()}`;
}

function tunnel(): string {
  if (daemonState.connection.phase !== "connected") {
    return `no service (${daemonState.connection.phase})`;
  }
  const status = daemonState.status;
  return status === null ? "unknown" : (ServiceStatus_Type[status] ?? String(status)).toLowerCase();
}

async function coreVersion(): Promise<string | null> {
  if (desktopService === null) {
    return null;
  }
  try {
    const info = await desktopService.getDaemonInfo({}, { signal: AbortSignal.timeout(3000) });
    return info.version;
  } catch {
    return null;
  }
}

/** vpn4tv.json: who sent it, from what. */
async function describe(code: string, logLines: number): Promise<Record<string, unknown>> {
  return {
    kind: KIND,
    client: client(),
    app: __APP_VERSION__,
    build: __APP_VERSION__,
    os: osLine(),
    arch: process.arch,
    core: await coreVersion(),
    process: "app",
    code,
    tunnel: tunnel(),
    logLines,
  };
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : `${value}`;
}

function clock(at: Date, utc: boolean): string {
  const month = utc ? at.getUTCMonth() : at.getMonth();
  const day = utc ? at.getUTCDate() : at.getDate();
  const hours = utc ? at.getUTCHours() : at.getHours();
  const minutes = utc ? at.getUTCMinutes() : at.getMinutes();
  const seconds = utc ? at.getUTCSeconds() : at.getSeconds();
  return `${pad2(month + 1)}-${pad2(day)} ${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;
}

function offset(at: Date): string {
  const minutes = -at.getTimezoneOffset();
  const sign = minutes < 0 ? "-" : "+";
  const whole = Math.abs(minutes);
  return `UTC${sign}${pad2(Math.floor(whole / 60))}:${pad2(whole % 60)}`;
}

/** The computer as it is at this moment, a line each; a line that cannot be read says so and the rest go on. */
async function state(): Promise<string[]> {
  const lines: string[] = [];
  const line = async (make: () => string | null | Promise<string | null>) => {
    try {
      const value = await make();
      if (value !== null) {
        lines.push(value);
      }
    } catch (error) {
      lines.push(`(not read: ${error instanceof Error ? error.name : "error"})`);
    }
  };
  const now = new Date();
  await line(() => `now: ${clock(now, true)} UTC, on the computer ${clock(now, false)} (${offset(now)})`);
  await line(() => `up: the computer for ${span(uptime() * 1000)}, the app for ${span(process.uptime() * 1000)}`);
  await line(() => `vpn: ${tunnel()}`);
  await line(() => {
    // The service's side: the error screen's words when the app cannot reach it.
    const connection = daemonState.connection;
    const version = connection.daemonVersion === undefined ? "" : `, service ${connection.daemonVersion}`;
    const error = connection.errorMessage === undefined ? "" : `: ${connection.errorMessage}`;
    return `service connection: ${connection.phase}${version}${error}`;
  });
  await line(() => {
    const perApp = perAppProxy();
    const perAppText = perApp.mode === "off" ? "off" : `${perApp.mode}(${perApp.apps.length})`;
    return (
      `settings: fakeDns=${fakeDnsEnabled()} perApp=${perAppText} allThroughVpn=${allThroughVpnEnabled()}` +
      ` bypassLan=${lanBypassEnabled()} autoConnect=${autoConnectEnabled()}`
    );
  });
  await line(() => interfacesLine(networkInterfaces()));
  await line(() => {
    const downloads = keyLines();
    return downloads.length === 0
      ? null
      : ["the last key downloads that did not go straight through, UTC:", ...downloads.map(({ at, message, times, last }) =>
          `  ${clock(at, true)} ${message}${times > 1 ? ` (${times} times, the last at ${clock(last, true)})` : ""}`)].join("\n");
  });
  await line(async () => {
    let entries: { name: string; crashedAt: number }[];
    let whose = "";
    try {
      entries = await reports.listCrashReports();
    } catch {
      // The service's own reports need the service; the app's are on this disk.
      entries = appReports.list();
      whose = " (the app's only: the service is unavailable)";
    }
    const recent = entries.filter((entry) => now.getTime() - entry.crashedAt < RECENT_CRASHES_MILLISECONDS);
    // Sent to bell by themselves (crashUpload.ts): the analyzer finds them by these names.
    return `crash reports in the last 7 days${whose}: ${recent.length === 0 ? "none" : recent.map((entry) => entry.name).join(", ")}`;
  });
  // Without the service there is no log on the screen: the app's own lines (appLog) stand in for it.
  if (daemonState.connection.phase !== "connected") {
    await line(() => {
      const own = serviceLogLines();
      return own.length === 0 ? "the app's own lines: none" : ["the app's own lines:", ...own.map((entry) => `  ${entry.message}`)].join("\n");
    });
  }
  return lines;
}

function home(): string | null {
  try {
    return homedir();
  } catch {
    return null;
  }
}

function deviceId(): string | null {
  try {
    return hwid();
  } catch {
    return null;
  }
}

// ---- how it goes

function errorText(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;
    const causeText = cause instanceof Error ? `: ${cause.message}` : "";
    return withoutAddresses(`${error.name === "TimeoutError" ? `no answer in ${ATTEMPT_MILLISECONDS / 1000} s` : error.message}${causeText}`);
  }
  return "failed";
}

/** One attempt at our receiver's own address and one at each mirror of the signed list; null when it went, else a few words on why not at the first. */
async function upload(text: string, code: string, core: string | null = null): Promise<string | null> {
  const why = await uploadTo(RECEIVER_URL, text, code, core);
  // Reached and refused: the same would be heard at every door.
  if (why === null || why.startsWith("HTTP 4")) {
    return why;
  }
  for (const url of otherDoors("/crash")) {
    if ((await uploadTo(url, text, code, core)) === null) {
      return null;
    }
  }
  return why;
}

async function uploadTo(url: string, text: string, code: string, core: string | null): Promise<string | null> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "X-Kind": KIND,
        "X-VC": __APP_VERSION__,
        "X-Client": client(),
        "X-App-Ver": __APP_VERSION__.slice(0, 40),
        "X-OS": osLine().slice(0, 40),
        "X-Device": osLine().slice(0, 120),
        "X-Report": code,
        ...(core === null ? {} : { "X-Core": core.slice(0, 40) }),
      },
      body: text,
      signal: AbortSignal.timeout(ATTEMPT_MILLISECONDS),
    });
    return response.ok ? null : `HTTP ${response.status}`;
  } catch (error) {
    return errorText(error);
  }
}

function directory(): string {
  return join(app.getPath("userData"), "support-reports");
}

async function save(code: string, text: string): Promise<boolean> {
  try {
    const folder = directory();
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, `${code}.txt`), text, "utf-8");
    // The newest few: a person pressing the button over and over must not fill the disk.
    const files = await keptFiles();
    for (const file of files.slice(0, Math.max(0, files.length - KEPT_FILES))) {
      await rm(file.path, { force: true });
    }
    return true;
  } catch {
    return false;
  }
}

/** The kept reports, oldest first. */
async function keptFiles(): Promise<{ path: string; code: string; modified: number }[]> {
  const folder = directory();
  let names: string[];
  try {
    names = await readdir(folder);
  } catch {
    return [];
  }
  const files: { path: string; code: string; modified: number }[] = [];
  for (const name of names) {
    if (!name.endsWith(".txt")) {
      continue;
    }
    const path = join(folder, name);
    try {
      files.push({ path, code: name.slice(0, -4), modified: (await stat(path)).mtimeMs });
    } catch {}
  }
  return files.sort((left, right) => left.modified - right.modified);
}

let notes: string[] = [];

/**
 * Builds and sends the report. [logLines]: the Logs screen's lines, oldest first. The code is the
 * customer's either way: sent now, kept to go by itself, or (failed) neither.
 */
export async function sendSupportReport(logLines: unknown): Promise<SupportReportResult> {
  if (!Array.isArray(logLines) || logLines.some((line) => typeof line !== "string")) {
    throw new Error("invalid log lines");
  }
  const log = (logLines as string[]).slice(-MAX_LOG_LINES);
  const code = newCode();
  let build: (more: string[]) => string;
  let text: string;
  let context: Record<string, unknown>;
  try {
    context = await describe(code, log.length);
    // How an earlier report of this run fared, as Android's SupportNotes: what support asks next.
    const lines = [...(await state()), ...notes];
    const id = deviceId();
    const homeFolder = home();
    const before = previousRun();
    build = (more) => body(context, [...lines, ...more, ...before], log, id, homeFolder);
    text = build([]);
  } catch {
    return { code, outcome: "failed" };
  }
  const why = await upload(text, code, typeof context.core === "string" ? context.core : null);
  if (why === null) {
    return { code, outcome: "sent" };
  }
  const line = `not sent at once: ${why}`;
  notes = [...notes, `report ${code} kept, ${line}`].slice(-10);
  return { code, outcome: (await save(code, build([line]))) ? "saved" : "failed" };
}

let retrying: Promise<void> | null = null;

/** Sends what sendSupportReport had to keep, oldest first; a report a week old is dropped. */
export function retryPendingSupportReports(): Promise<void> {
  if (retrying === null) {
    retrying = retryPending().finally(() => {
      retrying = null;
    });
  }
  return retrying;
}

async function retryPending(): Promise<void> {
  for (const file of await keptFiles()) {
    if (Date.now() - file.modified > KEPT_MILLISECONDS) {
      await rm(file.path, { force: true });
      continue;
    }
    let text: string;
    try {
      text = await readFile(file.path, "utf-8");
    } catch {
      continue;
    }
    if ((await upload(text, file.code)) !== null) {
      return; // no way now: the rest wait too
    }
    await rm(file.path, { force: true });
    notes = [...notes, `report ${file.code} kept earlier has gone`].slice(-10);
  }
}

let lastStatus: ServiceStatus_Type | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

/** At launch and a few seconds after each start or stop of the VPN (the network takes a moment). */
export function registerSupportReportRetries(): void {
  void retryPendingSupportReports();
  daemonState.on("change", () => {
    const status = daemonState.status;
    if (status === lastStatus) {
      return;
    }
    lastStatus = status;
    if (status !== ServiceStatus_Type.STARTED && status !== ServiceStatus_Type.IDLE) {
      return;
    }
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
    }
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void retryPendingSupportReports();
    }, 5000);
  });
}
