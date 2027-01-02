// VPN4TV: the end of the program. Whoever quits is done with the VPN as well: the
// service would keep it on, with nothing left on the screen to tell. An update,
// the end of the session and a package put over this one end the program too;
// those leave the VPN alone, for it comes back with what takes the program's place.

export interface LeavingOptions {
  stop: () => Promise<unknown>;
  hide: () => void;
  quit: () => void;
  /** Milliseconds: a service that does not answer must not hold the program. */
  patience: number;
}

export class Leaving {
  private left = false;
  private handedOver = false;

  constructor(private readonly options: LeavingOptions) {}

  /** A person quits. */
  byUser(): void {
    if (this.left) {
      return;
    }
    this.left = true;
    this.options.hide();
    const patience = new Promise((resolve) => {
      setTimeout(resolve, this.options.patience);
    });
    const stopped = this.options.stop().catch(() => undefined);
    void Promise.race([stopped, patience]).then(this.options.quit);
  }

  /** Something takes the program's place, or the session ends. */
  handOver(): void {
    this.handedOver = true;
  }

  /**
   * The system's own «Quit» (quit.ts). False: not yet, the program ends by itself
   * a moment later.
   */
  mayQuit(): boolean {
    if (!this.left && !this.handedOver) {
      this.byUser();
      return false;
    }
    return true;
  }
}
