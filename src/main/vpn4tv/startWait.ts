// VPN4TV: before the service gets a start, the app looks up the names of the
// servers, the keys behind them and a DNS server that answers. On a bad network
// that is a quarter of a minute, and a Cancel in the meantime was heard only
// when all of it was over. Now it ends the wait at once; what was asked for
// goes on by itself, and nobody looks at its answer.

import type { EventEmitter } from "node:events";

/** A stop was asked for while the start was being prepared. */
export class StartCancelled extends Error {
  constructor() {
    super("disconnected during the preparation of a start");
    this.name = "StartCancelled";
  }
}

/** The waiting of one start, from its beginning to end(). */
export class StartWait {
  private stopped = false;
  private readonly waiting = new Set<(error: Error) => void>();
  private readonly onStop = (): void => {
    this.stopped = true;
    for (const reject of this.waiting) {
      reject(new StartCancelled());
    }
    this.waiting.clear();
  };

  constructor(
    private readonly source: Pick<EventEmitter, "on" | "off">,
    private readonly event: string,
  ) {
    source.on(event, this.onStop);
  }

  /** What the work gives, or StartCancelled as soon as a stop is asked for. */
  for<T>(work: Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      if (this.stopped) {
        reject(new StartCancelled());
      } else {
        this.waiting.add(reject);
      }
      work.then(resolve, reject).finally(() => this.waiting.delete(reject));
    });
  }

  end(): void {
    this.source.off(this.event, this.onStop);
    this.waiting.clear();
  }
}
