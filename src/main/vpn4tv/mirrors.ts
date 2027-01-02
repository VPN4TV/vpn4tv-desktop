// VPN4TV: the mirrors of the signed list (mirrorList.ts) as this computer knows
// them: the newest list so far, the door our server was last reached by, and
// the getting of a newer list.

import { isOwnServer } from "./infra";
import {
  BUILT_IN_DATA,
  BUILT_IN_SIGNATURE,
  LIST_KEYS,
  LIST_PLACES,
  type Mirror,
  type MirrorKeys,
  type MirrorList,
  checkList,
  chooseList,
  findList,
  listPauseMs,
} from "./mirrorList";
import { shortReason } from "./outlineDynamic";

const DATA = "vpn4tv_mirrors_d";
const SIGNATURE = "vpn4tv_mirrors_s";
const LIST_TIME = "vpn4tv_mirrors_at";
const DOOR = "vpn4tv_mirror_door";
const DOOR_TIME = "vpn4tv_mirror_door_at";
const DAY_MS = 24 * 60 * 60 * 1000;
const PLACE_TIMEOUT_MS = 8_000;
const OTHERS_WAIT_MS = 2_000;
const MAXIMUM_LENGTH = 64 * 1024;

export interface MirrorsOptions {
  /** The settings: the names above. */
  keep: { get: (name: string) => unknown; set: (name: string, value: string | number | null) => void };
  /** A plain request without anything of ours in it (the places are other people's): the body of a good answer. */
  ask: (place: string, timeoutMs: number) => Promise<string>;
  log: (line: string, warn: boolean) => void;
  /** For the tests. */
  now?: () => number;
  keys?: MirrorKeys;
  own?: MirrorList | null;
  othersWaitMs?: number;
}

export class Mirrors {
  private current: MirrorList | null | undefined;
  private refreshing: Promise<void> | null = null;
  private nextAt = 0;
  private failures = 0;

  constructor(private readonly options: MirrorsOptions) {}

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private text(name: string): string | null {
    const value = this.options.keep.get(name);
    return typeof value === "string" && value !== "" ? value : null;
  }

  private time(name: string): number | null {
    const value = this.options.keep.get(name);
    return typeof value === "number" && Number.isFinite(value) ? value * 1000 : null;
  }

  /** The best list so far: the one kept from the last time or the one the app came with. */
  list(): MirrorList | null {
    if (this.current === undefined) {
      const { own = checkList(BUILT_IN_DATA, BUILT_IN_SIGNATURE), keys = LIST_KEYS } = this.options;
      const kept = checkList(this.text(DATA) ?? "", this.text(SIGNATURE) ?? "", keys);
      this.current = chooseList(own, kept === null ? [] : [kept]);
    }
    return this.current;
  }

  /** What follows the host in a link («/configs/…») at every door of the list, in its order. */
  at(rest: string, except: Mirror | null = null): string[] {
    return (this.list()?.mirrors ?? []).filter((mirror) => mirror.base !== except?.base).map((mirror) => mirror.base + rest);
  }

  /** The mirror a request got through by within the last day: the next one starts there. Null: with the usual two. */
  last(): Mirror | null {
    const base = this.text(DOOR);
    const at = this.time(DOOR_TIME);
    if (base === null || at === null || this.now() - at < 0 || this.now() - at >= DAY_MS) {
      return null;
    }
    // Still in the list: a door taken out of it is not used any more.
    return this.list()?.mirrors.find((mirror) => mirror.base === base) ?? null;
  }

  /** The server answered at this address: remembered when it is a mirror's, and one of the usual two ends that. */
  worked(url: string): void {
    const door = this.list()?.mirrors.find((mirror) => url.startsWith(`${mirror.base}/`));
    if (door !== undefined) {
      if (this.last()?.base !== door.base) {
        this.options.log(`our server answered through ${door.host}`, false);
      }
      this.options.keep.set(DOOR, door.base);
      this.options.keep.set(DOOR_TIME, Math.floor(this.now() / 1000));
    } else if (isOwnServer(url) && this.text(DOOR) !== null) {
      this.options.keep.set(DOOR, null);
      this.options.keep.set(DOOR_TIME, null);
    }
  }

  /**
   * Asks every place for the list at once and takes the best of what comes: the first good one, and what the others bring
   * within two seconds of it. Not more often than listPauseMs says; who comes too early goes by the list there is, who
   * comes while another asks waits for that. Ten seconds or so at most.
   */
  refresh(): Promise<void> {
    if (this.refreshing === null && this.now() >= this.nextAt) {
      this.refreshing = this.fetchList().finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing ?? Promise.resolve();
  }

  /** Once a week while everything works, so that the list is there on the day it is needed. */
  refreshWeekly(): Promise<void> {
    const at = this.time(LIST_TIME);
    return at !== null && this.now() - at >= 0 && this.now() - at < 7 * DAY_MS ? Promise.resolve() : this.refresh();
  }

  private async fetchList(): Promise<void> {
    const have = this.list();
    const received = await this.receive([...new Set([...LIST_PLACES, ...(have?.places ?? [])])]);
    this.failures = received.length === 0 ? this.failures + 1 : 0;
    this.nextAt = this.now() + listPauseMs(this.failures);
    const chosen = chooseList(have, received);
    this.options.log(
      received.length === 0 ? "mirrors: no list came" : `mirrors: a list came from ${received.length} places, ${chosen?.mirrors.length ?? 0} doors`,
      received.length === 0,
    );
    if (received.length > 0) {
      this.options.keep.set(LIST_TIME, Math.floor(this.now() / 1000));
    }
    if (chosen !== null && chosen.data !== have?.data) {
      this.current = chosen;
      this.options.keep.set(DATA, chosen.data);
      this.options.keep.set(SIGNATURE, chosen.signature);
    }
  }

  private receive(places: string[]): Promise<MirrorList[]> {
    return new Promise((resolve) => {
      const received: MirrorList[] = [];
      let open = places.length;
      let ended = false;
      const end = (): void => {
        ended = true;
        clearTimeout(timer);
        resolve(received);
      };
      let timer = setTimeout(end, PLACE_TIMEOUT_MS + OTHERS_WAIT_MS);
      for (const place of places) {
        void this.askPlace(place).then((list) => {
          open -= 1;
          if (ended) {
            return;
          }
          if (list !== null) {
            received.push(list);
            if (received.length === 1) {
              clearTimeout(timer);
              timer = setTimeout(end, this.options.othersWaitMs ?? OTHERS_WAIT_MS);
            }
          }
          if (open === 0) {
            end();
          }
        });
      }
    });
  }

  private async askPlace(place: string): Promise<MirrorList | null> {
    try {
      const list = findList((await this.options.ask(place, PLACE_TIMEOUT_MS)).slice(0, MAXIMUM_LENGTH), this.options.keys);
      if (list === null) {
        throw new Error("no signed list in the answer");
      }
      return list;
    } catch (error) {
      this.options.log(`mirrors: ${new URL(place).host}: ${shortReason(error, PLACE_TIMEOUT_MS)}`, true);
      return null;
    }
  }
}
