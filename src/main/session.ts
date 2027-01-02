// VPN4TV: what happens to the connection while nobody looks: its record for a
// report to support (vpn4tv/runRecord.ts), and a notification of the system when
// it has ended though nobody disconnected (vpn4tv/endWatch.ts).

import { homedir, uptime } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";

import { app, Notification } from "electron";

import { LogLevel, ServiceStatus_Type } from "../shared/gen/daemon/started_service_pb";
import { type DesktopMessageKey, desktopLanguageFromLocale, translateDesktop } from "../shared/translations";
import { onServiceLogLine } from "./appLog";
import { startedService } from "./daemon";
import { preferredLocale } from "./locale";
import { daemonState } from "./state";
import { hwid } from "./vpn4tv";
import { EndWatch } from "./vpn4tv/endWatch";
import { RunRecord, type RunState } from "./vpn4tv/runRecord";
import { scrub } from "./vpn4tv/supportReportText";

const LOOK_MILLISECONDS = 5 * 60 * 1000;
const LOG_WAIT_MILLISECONDS = 5_000;

/** The core's log as it stands: the first part of the stream is all that is kept. */
async function logNow(): Promise<{ level: LogLevel; message: string }[]> {
  if (startedService === null || daemonState.status === null) {
    return [];
  }
  const end = new AbortController();
  const limit = setTimeout(() => end.abort(), LOG_WAIT_MILLISECONDS);
  try {
    for await (const log of startedService.subscribeLog({}, { signal: end.signal })) {
      return log.messages;
    }
  } catch {
    // None then.
  } finally {
    clearTimeout(limit);
    end.abort();
  }
  return [];
}

/** The warnings and errors of it. */
async function problems(): Promise<string[]> {
  return (await logNow()).filter(({ level }) => level <= LogLevel.WARN).map(({ message }) => message);
}

/** VPN4TV: for a report sent from an error, where no log is on the screen. */
export async function logLines(): Promise<string[]> {
  return (await logNow()).map(({ message }) => stripVTControlCharacters(message));
}

let record: RunRecord | null = null;

/** For a report: the connection before the one that runs, or the last one. */
export function previousRun(): string[] {
  return record?.previous() ?? [];
}

function runState(): RunState {
  switch (daemonState.status) {
    case ServiceStatus_Type.STARTED:
      return "on";
    case ServiceStatus_Type.STARTING:
      return "starting";
    case ServiceStatus_Type.STOPPING:
      return "stopping";
    case ServiceStatus_Type.FATAL:
      return "failed";
    case null:
      return "away";
    default:
      return "idle";
  }
}

let notification: Notification | null = null;

function tell(showWindow: () => void): void {
  // Another user who has taken the service over has a connection of his own.
  if (daemonState.connection.phase === "owned-by-other-user" || !Notification.isSupported()) {
    return;
  }
  const say = (key: DesktopMessageKey): string => translateDesktop(desktopLanguageFromLocale(preferredLocale()), key);
  notification = new Notification({ title: say("The VPN turned off"), body: say("The internet goes without it now.") });
  notification.on("click", showWindow);
  notification.show();
}

export function watchSession(showWindow: () => void): void {
  const home = homedir();
  const device = hwid();
  const kept = new RunRecord({
    directory: join(app.getPath("userData"), "support"),
    version: __APP_VERSION__,
    startedAt: async () => {
      const at = Number((await startedService?.getStartedAt({}))?.startedAt ?? 0);
      return at > 0 ? at : null;
    },
    problems,
    lastError: () => daemonState.lastError,
    stopRequestedAt: () => daemonState.stopRequestedAt,
    clean: (line) => scrub(line, device, home),
    bootedAt: () => Date.now() - uptime() * 1000,
  });
  record = kept;
  onServiceLogLine((line) => kept.note(`${line.warn ? "WARN " : ""}${line.message}`));
  const watch = new EndWatch({
    running: () => {
      const state = runState();
      return state === "on" || state === "starting" ? state : "off";
    },
    stopRequestedAt: () => daemonState.stopRequestedAt,
    ended: () => tell(showWindow),
  });
  daemonState.on("change", () => {
    void kept.take(runState());
    watch.changed();
  });
  setInterval(() => void kept.tick(), LOOK_MILLISECONDS).unref();
  app.on("before-quit", () => kept.write());
}
