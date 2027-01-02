// VPN4TV: how fast it goes at this moment, for the tip of the icon. It is asked
// for only as long as somebody can read it: the tip stays a few seconds after the
// last move of the pointer. As Speed in Tray.cs of the program for Windows.

import { ServiceStatus_Type } from "../shared/gen/daemon/started_service_pb";
import { startedService } from "./daemon";
import { daemonState } from "./state";

const STAYS_MILLISECONDS = 6_000;
/** A system shows the tip half a second after the pointer has come: the first measure is to be ready by then. */
const INTERVAL_SECONDS = 0.3;

const UNITS = ["B", "KB", "MB", "GB", "TB"];

/** What came in one interval, as so much in a second. */
function speedOf(bytes: bigint): string {
  let value = Number(bytes) / INTERVAL_SECONDS;
  let unit = 0;
  while (value >= 1000 && unit < UNITS.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${unit === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${UNITS[unit]}`;
}

export class TraySpeed {
  /** «↓ 1.2 MB/s», «↑ 30 KB/s»; empty while nobody looks. */
  lines: string[] = [];
  private stop: NodeJS.Timeout | null = null;
  private watching: AbortController | null = null;

  constructor(
    private readonly perSecond: (size: string) => string,
    private readonly changed: () => void,
  ) {}

  /** The pointer is over the icon. */
  look(): void {
    if (this.stop !== null) {
      clearTimeout(this.stop);
    }
    this.stop = setTimeout(() => {
      this.stop = null;
      this.watching?.abort();
    }, STAYS_MILLISECONDS);
    if (this.watching === null && daemonState.status === ServiceStatus_Type.STARTED) {
      void this.follow();
    }
  }

  private async follow(): Promise<void> {
    const watching = new AbortController();
    this.watching = watching;
    try {
      let measured = false;
      const answers = startedService?.subscribeStatus({ interval: BigInt(INTERVAL_SECONDS * 1e9) }, { signal: watching.signal });
      for await (const status of answers ?? []) {
        // The first answer has nothing behind it to be compared with.
        if (measured) {
          this.lines = [`↓ ${this.perSecond(speedOf(status.downlink))}`, `↑ ${this.perSecond(speedOf(status.uplink))}`];
          this.changed();
        }
        measured = true;
      }
    } catch {
      // Nobody looks any more, or the connection is over.
    }
    this.watching = null;
    if (this.lines.length > 0) {
      this.lines = [];
      this.changed();
    }
  }
}
