// VPN4TV: notices a connection that has ended though nobody disconnected: the
// service fell and did not bring it back, another program stopped it, or a
// restart with a refreshed key failed. Nothing on the screen said so, and the
// person went on without the VPN.

/** What the service says of the connection: "starting" is a start of ours too. */
export type Running = "on" | "starting" | "off";

export interface EndWatchOptions {
  running: () => Running;
  /** When somebody last asked for a stop: a connection that ended without that has ended by itself. */
  stopRequestedAt: () => number;
  ended: () => void;
  /** The service brings the connection back after a fall in a few seconds, and a restart of ours takes as long. */
  patienceMs?: number;
}

export class EndWatch {
  private on = false;
  private since = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly options: EndWatchOptions) {}

  /** The state has changed, maybe. */
  changed(): void {
    const running = this.options.running();
    if (running === "on") {
      if (!this.on || this.timer !== null) {
        this.on = true;
        this.since = Date.now();
      }
      this.stopTimer();
    } else if (this.on && this.timer === null) {
      this.wait();
    }
  }

  private wait(): void {
    this.timer = setTimeout(() => this.look(), this.options.patienceMs ?? 12_000);
    this.timer.unref();
  }

  private stopTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private look(): void {
    this.timer = null;
    const running = this.options.running();
    if (running === "on") {
      return;
    }
    const asked = this.options.stopRequestedAt() >= this.since;
    if (running === "starting" && !asked) {
      // Still on its way.
      this.wait();
      return;
    }
    this.on = false;
    if (!asked) {
      this.options.ended();
    }
  }
}
