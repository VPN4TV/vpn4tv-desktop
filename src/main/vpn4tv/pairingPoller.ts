// VPN4TV: the question of the add-key screen, «has the bot sent anything for
// this id?»: a long poll that the server holds for 25 s.
//
// Until 1.0.9 the two ids of the screen, the one in the QR and the ten digits,
// were asked one after the other, and each of them at the mirror only after the
// main address had had its full time. Where a network drops what goes to
// api.vpn4tv.com without a word, the first question for the digits reached the
// server after a minute and a half, and the window was closed by then.
//
// Now both ids are asked at the same time, a listen() for each, and the other
// places join as soon as the first has failed or has not CONNECTED within
// joinAfterMs. The first keeps its own time meanwhile, so a network that is slow
// and not closed loses nothing. A place that failed is asked again for as long
// as another one is still trying: the mirror may answer with an error while our
// server restarts, and a silent main address takes half a minute to give up. The
// place that answered is the first to be asked from then on. Where none of them
// lets anybody in, the mirrors of the signed list are asked as well. As
// PairingPoller.kt on Android.

import { type PollOutcome, pollOutcome } from "./onboarding";

/** Whether the screen has our server, as far as its questions can tell. */
export type PairingLink = "connecting" | "connected" | "noConnection";

/** One place to ask at. */
export interface PollPlace {
  /** The same for the same place, whatever is asked. */
  name: string;
  /**
   * Calls back when the connection stands (TLS included), resolves with the body of a good answer, rejects for anything
   * else. Aborted, it lets go of the connection at once.
   */
  ask: (connected: () => void, signal: AbortSignal) => Promise<string>;
}

/** Where a question for an id can be asked. */
export interface PollPlaces {
  /** The ones the app knows by itself, the main one first. */
  usual: (id: string) => PollPlace[];
  /** At the mirror that let a request through within the day: asked along with the first. */
  known: (id: string) => PollPlace[];
  /** At every mirror of the list: once per question, when none of the usual ones has connected. */
  others: (id: string) => Promise<PollPlace[]>;
  /** The server answered there. */
  answered: (place: PollPlace) => void;
}

export interface PollTimes {
  joinAfterMs: number;
  othersAfterMs: number;
  steadyAfterMs: number;
  silentAfterMs: number;
  pauseMs: number;
  longPauseMs: number;
}

const TIMES: PollTimes = {
  joinAfterMs: 5_000,
  othersAfterMs: 10_000,
  steadyAfterMs: 1_500,
  silentAfterMs: 20_000,
  pauseMs: 1_000,
  longPauseMs: 5_000,
};

/** Which of the places answered last. For as long as the app runs: the next screen starts with the place that works here. */
const lastWorking = { name: "" };

/** Connections of one question that stand at this moment, and whether one ever did. */
interface Here {
  count: number;
  connected: boolean;
}

export class PairingPoller {
  link: PairingLink = "connecting";
  onLink: (link: PairingLink) => void = () => {};
  private readonly times: PollTimes;
  /** Connections that stand at this moment, of both ids. */
  private standing = 0;

  constructor(
    private readonly places: PollPlaces,
    times: Partial<PollTimes> = {},
    private readonly working: { name: string } = lastWorking,
  ) {
    this.times = { ...TIMES, ...times };
  }

  private say(link: PairingLink): void {
    if (this.link !== link) {
      this.link = link;
      this.onLink(link);
    }
  }

  /** Asks for the id until it is aborted or its answer has been taken ([take] gives true: this was all that is waited for). */
  async listen(id: string, take: (outcome: PollOutcome) => Promise<boolean>, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const outcome = await this.ask(id, signal);
      if (signal.aborted || (await take(outcome))) {
        return;
      }
      // The server gives a key again for three minutes; what else it sends is followed by the key.
      const long = outcome.kind === "networkError" || (outcome.kind === "data" && outcome.payload.type === "vpn_config_processed");
      await this.wait(long ? this.times.longPauseMs : this.times.pauseMs, signal);
    }
  }

  private wait(milliseconds: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, milliseconds);
      signal.addEventListener("abort", done);
    });
  }

  /** One question, at one place or at several; the first answer ends it. */
  ask(id: string, outer: AbortSignal): Promise<PollOutcome> {
    return new Promise((resolve) => {
      const end = new AbortController();
      const timers: NodeJS.Timeout[] = [];
      const all = this.places.usual(id);
      const usual = all.length;
      const order = all.map((_, place) => place).sort((a, b) => Number(all[b].name === this.working.name) - Number(all[a].name === this.working.name));
      const asked = new Set<number>();
      const here: Here = { count: 0, connected: false };
      let open = 0;
      let reached = false;
      // The mirrors of the list have been asked for; and whether their addresses are still to come.
      let searched = false;
      let due = false;
      let over = false;

      const finish = (outcome: PollOutcome): void => {
        if (over) {
          return;
        }
        over = true;
        timers.forEach(clearTimeout);
        outer.removeEventListener("abort", stop);
        end.abort();
        resolve(outcome);
      };
      const stop = (): void => finish({ kind: "networkError" });
      const later = (milliseconds: number, what: () => void): void => {
        timers.push(
          setTimeout(() => {
            if (!over) {
              what();
            }
          }, milliseconds),
        );
      };
      const askAt = (place: number): void => {
        asked.add(place);
        open += 1;
        const stands = this.standingHere(here);
        // A page of the network's own (a login, a notice of the provider) is no answer of ours.
        const body = all[place].ask(stands.begin, end.signal).then(
          (text) => (pollOutcome(text).kind === "data" || isNothingYet(text) ? text : null),
          () => null,
        );
        void body.then((text) => {
          stands.end();
          if (!over) {
            ended(place, text, stands.begun());
          }
        });
      };
      const askOthers = (): void => {
        if (searched) {
          return;
        }
        searched = true;
        due = true;
        void this.places.others(id).then(
          (found) => more(found, true),
          () => more([], true),
        );
      };
      const more = (found: PollPlace[], last: boolean): void => {
        if (over) {
          return;
        }
        if (last) {
          due = false;
        }
        for (const place of found) {
          if (all.every((known) => known.name !== place.name)) {
            all.push(place);
            askAt(all.length - 1);
          }
        }
        // Nothing new, and the usual ones have given up meanwhile. The other id may have its connection.
        if (open === 0 && !due) {
          if (this.standing === 0) {
            this.say("noConnection");
          }
          finish({ kind: "networkError" });
        }
      };
      const ended = (place: number, text: string | null, stood: boolean): void => {
        open -= 1;
        reached ||= stood;
        if (text !== null) {
          // A mirror has no place among the usual ones: it is remembered elsewhere.
          if (place < usual) {
            this.working.name = all[place].name;
          }
          this.places.answered(all[place]);
          this.say("connected");
          finish(pollOutcome(text));
          return;
        }
        const next = order.find((other) => !asked.has(other));
        if (next !== undefined) {
          askAt(next);
        }
        // Every place has failed and none was even reached: the network is shut to them.
        if (open === 0 && !reached) {
          askOthers();
        }
        if (open === 0 && due) {
          return;
        }
        if (open > 0) {
          // Another one may be silent for long: this one again meanwhile, but not while another holds the question.
          later(this.times.longPauseMs, () => {
            if (here.count === 0) {
              askAt(place);
            }
          });
          return;
        }
        // Reached and answered with an error: nothing the user could check, our server is at fault.
        if (this.standing === 0) {
          this.say(reached ? "connecting" : "noConnection");
        }
        finish({ kind: "networkError" });
      };

      if (outer.aborted) {
        finish({ kind: "networkError" });
        return;
      }
      outer.addEventListener("abort", stop);
      later(this.times.silentAfterMs, () => {
        if (this.standing === 0 && !reached) {
          this.say("noConnection");
        }
      });
      askAt(order[0]);
      // Not even a connection yet: the other places too, the first goes on.
      later(this.times.joinAfterMs, () => {
        if (!here.connected) {
          order.filter((place) => !asked.has(place)).forEach(askAt);
        }
      });
      later(this.times.othersAfterMs, () => {
        if (!here.connected) {
          askOthers();
        }
      });
      const known = this.places.known(id);
      if (known.length > 0) {
        more(known, false);
      }
    });
  }

  /**
   * One connection, counted while it stands. «Connected» is said once it has stood for steadyAfterMs: the server holds a
   * question, an error of its own comes at once. begin() may come late, from a request that is not waited for any more:
   * then it counts for nothing.
   */
  private standingHere(here: Here): { begin: () => void; end: () => void; begun: () => boolean } {
    let state: "new" | "stands" | "ended" = "new";
    let begun = false;
    return {
      begin: () => {
        if (state !== "new") {
          return;
        }
        state = "stands";
        begun = true;
        here.connected = true;
        here.count += 1;
        this.standing += 1;
        setTimeout(() => {
          if (state === "stands") {
            this.say("connected");
          }
        }, this.times.steadyAfterMs).unref();
      },
      end: () => {
        if (state === "stands") {
          here.count -= 1;
          this.standing -= 1;
        }
        state = "ended";
      },
      begun: () => begun,
    };
  }
}

/** Our server's own word that there is nothing yet, as opposed to any other text. */
function isNothingYet(text: string): boolean {
  const outcome = pollOutcome(text);
  return outcome.kind === "empty" && outcome.proxy !== undefined;
}
