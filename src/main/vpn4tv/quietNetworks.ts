// VPN4TV: networks where the VPN is not wanted, at home behind a router with a
// VPN for one: it turns itself off there and comes back when the computer has
// left them. Whoever presses «Connect» there all the same has the last word
// until the network changes. As QuietNetworks of the program for Windows.

import type { KnownNetwork } from "./knownNetworks";

export interface QuietNetworksHost {
  /** What the person has ticked. */
  quiet(): KnownNetwork[];
  now(): Promise<KnownNetwork[]>;
  /** The VPN is up or on its way up. */
  runsOrStarts(): boolean;
  /** The service can be asked. */
  isThere(): boolean;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  /** The rule has turned the VPN off and owes it back; kept over a restart of the app. */
  paused(): boolean;
  setPaused(value: boolean): void;
  log(line: string): void;
  changed(): void;
}

export class QuietNetworks {
  /** The network in which the VPN is off by the rule at this moment. */
  here: KnownNetwork | null = null;
  private where = "";
  private overruled = false;
  private looking: Promise<void> = Promise.resolve();

  constructor(private readonly host: QuietNetworksHost) {}

  /** Somebody has pressed Connect or Disconnect: their word stands until the network changes. */
  asked(): void {
    this.overruled = true;
    this.host.setPaused(false);
    this.be(null);
  }

  /** The list has changed. */
  lookAgain(): Promise<void> {
    this.overruled = false;
    return this.look();
  }

  /** The app is about to connect by itself. Not here: it will when the computer has gone elsewhere. */
  async holdsBack(): Promise<boolean> {
    const quiet = this.host.quiet();
    if (quiet.length === 0 || this.match(await this.host.now(), quiet) === null) {
      return false;
    }
    this.host.setPaused(true);
    return true;
  }

  look(): Promise<void> {
    this.looking = this.looking.then(
      () => this.lookNow(),
      () => this.lookNow(),
    );
    return this.looking;
  }

  private async lookNow(): Promise<void> {
    const quiet = this.host.quiet();
    if (quiet.length === 0 && !this.host.paused()) {
      this.be(null);
      return;
    }
    const now = await this.host.now();
    // Between two networks there is a moment without any: that is not «elsewhere» yet.
    if (now.length === 0) {
      return;
    }
    const place = now
      .map((network) => network.id)
      .sort()
      .join(" ");
    if (place !== this.where && this.where !== "") {
      this.overruled = false;
    }
    this.where = place;
    const home = this.match(now, quiet);
    if (home !== null && !this.overruled) {
      if (this.host.runsOrStarts()) {
        this.host.log("the VPN turns itself off: this is a network without it, as the settings say");
        await this.quietly(() => this.host.disconnect());
        this.host.setPaused(true);
      }
      this.be(home);
      return;
    }
    this.be(null);
    if (!this.host.paused() || !this.host.isThere()) {
      return;
    }
    this.host.setPaused(false);
    if (this.host.runsOrStarts()) {
      return;
    }
    this.host.log("the VPN comes back: this is another network");
    await this.quietly(() => this.host.connect());
  }

  private match(now: KnownNetwork[], quiet: KnownNetwork[]): KnownNetwork | null {
    return now.find((network) => quiet.some((known) => known.id === network.id)) ?? null;
  }

  private async quietly(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      this.host.log(`networks: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private be(here: KnownNetwork | null): void {
    if (this.here?.id !== here?.id) {
      this.here = here;
      this.host.changed();
    }
  }
}
