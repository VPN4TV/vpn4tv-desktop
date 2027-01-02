// VPN4TV: the connection as the disk keeps it: the app's own lines, the core's
// warnings and errors, and how it ended. So a report to support that is sent
// after a restart still says how the connection before it went: the service
// keeps the log of the last start only, and the app's lines end with the app.
//
// run.txt is the record of the connection that runs, or of the last one; the
// next one makes it previous-run.txt. Restarts of ours and of the service within
// a minute belong to the same connection. Lines go to the disk as they would go
// into a report: without keys, links and addresses. As RunRecord.cs of the new
// Windows program; the form is that of Apple's RunJournal, which support and its
// assistant read.

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { span } from "./supportReportText";

export const PREVIOUS_RUN_HEADER = "—— the VPN's previous session, as the computer's storage kept it ——";
const BEGAN = "session began: ";
const WRITTEN = "written: ";
const BOOT = "device up since: ";
const VPN = "vpn: ";
const NOTES = "— the app's own lines —";
const CORE = "— the core's warnings and errors, newest last —";
const MAXIMUM_CORE = 150;
const MAXIMUM_NOTES = 200;
const MAXIMUM_LINE = 1000;
const SAME_FOR_MS = 60_000;

export type RunState = "on" | "starting" | "stopping" | "idle" | "failed" | "away";

export interface RunRecordOptions {
  directory: string;
  version: string;
  /** When the running connection began, by the service; null when it cannot say. */
  startedAt: () => Promise<number | null>;
  /** The warnings and errors of the core's log as it stands, the oldest first. */
  problems: () => Promise<string[]>;
  lastError: () => string;
  stopRequestedAt: () => number;
  /** A line as it may go to the disk; null for one with a secret. */
  clean: (line: string) => string | null;
  now?: () => number;
  bootedAt: () => number;
}

export class RunRecord {
  /** What the record had when this run of the app took it up, then the app's lines since. */
  private notes: string[] = [];
  private core: string[] = [];
  private began: number | null = null;
  private lostAt = 0;
  private onSince = 0;
  private vpn = "";
  private written = "";
  private state: RunState = "away";
  private on = false;
  private byUser = false;
  /** One step at a time: each asks the service. */
  private turn: Promise<void> = Promise.resolve();

  constructor(private readonly options: RunRecordOptions) {}

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private path(name: string): string {
    return join(this.options.directory, name);
  }

  /** The state of the connection, whenever it may have changed. */
  take(state: RunState): Promise<void> {
    if (state !== this.state) {
      this.state = state;
      this.turn = this.turn.then(() => this.step(state)).catch(() => {});
    }
    return this.turn;
  }

  /** Some time has gone by. */
  tick(): Promise<void> {
    this.turn = this.turn
      .then(async () => {
        if (this.on) {
          await this.collect();
          this.write();
        }
      })
      .catch(() => {});
    return this.turn;
  }

  /** A line of the app's own. */
  note(line: string): void {
    const clean = this.options.clean(`${stamp(this.now())} ${line}`);
    if (clean !== null) {
      this.notes.push(clean.slice(0, MAXIMUM_LINE));
      if (this.notes.length > MAXIMUM_NOTES) {
        this.notes.shift();
      }
    }
  }

  private async step(state: RunState): Promise<void> {
    if (state === "on") {
      await this.begin();
    } else if (state === "stopping") {
      // The log is still there; the next start clears it.
      if (this.on) {
        await this.collect();
      }
    } else if (state !== "starting" && this.on) {
      await this.collect();
      this.on = false;
      this.lostAt = this.now();
      this.byUser = this.options.stopRequestedAt() >= this.onSince;
      const why = this.byUser
        ? "stopped (the user)"
        : state === "failed"
          ? `failed: ${oneLine(this.options.lastError())}`
          : state === "away"
            ? "the service went away"
            : "stopped, not by the user";
      this.vpn = `off, ${why} at ${stamp(this.lostAt)}`;
    } else {
      return;
    }
    this.write();
  }

  private async begin(): Promise<void> {
    const now = this.now();
    // A restart goes by way of «stopping» and «starting» alone.
    if (this.began !== null && (this.on || (!this.byUser && now - this.lostAt < SAME_FOR_MS))) {
      this.vpn = `on, started at ${stamp(this.began)}, again at ${stamp(now)}`;
    } else {
      const at = (await this.options.startedAt().catch(() => null)) ?? now;
      const lines = this.began === null ? read(this.path("run.txt")) : [];
      const known = numberOf(lines, BEGAN);
      if (known !== null && Math.abs(known - at) < 5_000) {
        // It went on while the app was not there.
        this.notes = [...between(lines, NOTES, CORE), ...this.notes];
        this.core = between(lines, CORE, null).filter((line) => line !== "(none)");
      } else {
        this.core = [];
        // What was written right before the start belongs to it.
        this.notes = this.notes.slice(-20);
        this.rotate(now);
      }
      this.began = at;
      this.vpn = `on, started at ${stamp(at)}`;
    }
    this.on = true;
    this.onSince = now;
    this.byUser = false;
  }

  /** run.txt becomes previous-run.txt with how its connection ended. */
  private rotate(now: number): void {
    const lines = read(this.path("run.txt"));
    if (lines.length > 0) {
      try {
        this.put("previous-run.txt", [...lines, this.ended(lines, now, "this start")]);
        rmSync(this.path("run.txt"), { force: true });
      } catch {
        // The older one stays.
      }
    }
  }

  /** What the core has written since the last look: its log holds the newest lines of the start that runs. */
  private async collect(): Promise<void> {
    let fresh = (await this.options.problems().catch(() => []))
      .map((line) => this.options.clean(line)?.slice(0, MAXIMUM_LINE) ?? null)
      .filter((line): line is string => line !== null);
    const last = this.core.at(-1);
    if (last !== undefined) {
      fresh = fresh.slice(fresh.lastIndexOf(last) + 1);
    }
    this.core = [...this.core, ...fresh].slice(-MAXIMUM_CORE);
  }

  /** Now: also when the app is about to end. */
  write(): void {
    if (this.began === null) {
      return;
    }
    const body = [`${VPN}${this.vpn}`, NOTES, ...this.notes, CORE, ...(this.core.length > 0 ? this.core : ["(none)"])];
    const text = body.join("\n");
    if (text === this.written) {
      return;
    }
    const now = this.now();
    const boot = this.options.bootedAt();
    try {
      this.put("run.txt", [
        `${BEGAN}${stamp(this.began)} (${Math.round(this.began)}), app ${this.options.version}, process ${process.pid}`,
        `${WRITTEN}${stamp(now)} (${Math.round(now)})`,
        `${BOOT}${stamp(boot)} (${Math.round(boot)})`,
        ...body,
      ]);
      this.written = text;
    } catch {
      // The next time.
    }
  }

  /** For a report: with the VPN up the connection before the one that runs; with it down the last one. Empty when there is none. */
  previous(): string[] {
    const last = this.state === "on" || this.state === "stopping" ? [] : read(this.path("run.txt"));
    if (last.length > 0) {
      return [PREVIOUS_RUN_HEADER, ...last, this.ended(last, this.now(), "this report")];
    }
    const previous = read(this.path("previous-run.txt"));
    return previous.length > 0 ? [PREVIOUS_RUN_HEADER, ...previous] : [];
  }

  /** How the connection of these lines ended, as a start or a report sees it. */
  private ended(lines: string[], now: number, until: string): string {
    const off = lines.find((line) => line.startsWith(VPN))?.slice(VPN.length).startsWith("off") !== false;
    // By the clock the computer's start moves by seconds without one.
    const boot = numberOf(lines, BOOT);
    const restarted = boot !== null && this.options.bootedAt() - boot > 60_000;
    let text = off
      ? restarted
        ? "the VPN was off; the computer restarted since."
        : "the VPN was off."
      : restarted
        ? "the computer restarted with the VPN on."
        : "the VPN went off while the app was not there, or together with it.";
    // Not when it ended: the record is written after a change only, so a quiet connection that went on for hours ends at its last change.
    const last = numberOf(lines, WRITTEN);
    if (!off && last !== null) {
      text += ` Nothing changed after ${stamp(last)}; it ended at some moment between then and ${until}, ${span(now - last)} later.`;
    }
    return `— ended: ${text} —`;
  }

  private put(name: string, lines: string[]): void {
    mkdirSync(this.options.directory, { recursive: true });
    const path = this.path(name);
    writeFileSync(`${path}.new`, `${lines.join("\n")}\n`);
    renameSync(`${path}.new`, path);
  }
}

function read(path: string): string[] {
  try {
    return readFileSync(path, "utf8").split("\n").filter((line) => line !== "");
  } catch {
    return [];
  }
}

/** The number in the first brackets of the line that begins so. */
function numberOf(lines: string[], name: string): number | null {
  const found = /\((\d+)\)/u.exec(lines.find((line) => line.startsWith(name)) ?? "");
  return found === null ? null : Number(found[1]);
}

function between(lines: string[], from: string, to: string | null): string[] {
  const start = lines.indexOf(from);
  const end = to === null ? -1 : lines.indexOf(to);
  return start < 0 ? [] : lines.slice(start + 1, end < 0 ? undefined : end);
}

function oneLine(text: string): string {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length > 300 ? `${line.slice(0, 300)}…` : line;
}

/** By the same clock as the other lines of a report: UTC. */
function stamp(at: number): string {
  return new Date(at).toISOString().slice(5, 19).replace("T", " ");
}
