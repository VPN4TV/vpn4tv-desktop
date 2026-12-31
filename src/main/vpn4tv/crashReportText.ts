// VPN4TV: what of a crash report goes to bell by itself (crashUpload.ts), without Electron so the unit
// tests can run it.
//
// Named parts only, as on Apple (ReportUploader.swift): the versions and the reason (metadata.json) and the
// crash itself (go.log, native.log, js.log). Never configuration.json: that is the last connection with the
// addresses and the passwords of the person's key, ours or another provider's; up to 1.0.6 it went too. A
// file nobody thought of stays on the computer until it is named here.

import { part, scrub } from "./supportReportText";

const SENT_PARTS: ReadonlySet<string> = new Set(["metadata.json", "go.log", "native.log", "js.log"]);

export interface CrashReportPart {
  name: string;
  content: string;
  isBinary: boolean;
}

/** The text of the upload; keys, UUIDs, the paths of links and the installation ID are taken out of every line. */
export function crashReportText(
  files: readonly CrashReportPart[],
  deviceId: string | null,
  home: string | null = null,
): string {
  return files
    .filter((file) => !file.isBinary && file.content !== "" && SENT_PARTS.has(file.name))
    .map((file) => {
      const lines = file.content
        .split("\n")
        .map((line) => scrub(line, deviceId, home))
        .filter((line): line is string => line !== null);
      return part(file.name, lines.join("\n"));
    })
    .join("")
    .trimEnd();
}
