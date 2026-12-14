// VPN4TV: «download the key now» — our key server's generation number, asked
// for while the app runs. As Android's bg/GenerationWatch.kt.
//
// Why: on 2026-12-14 four servers were taken out of every key at 09:32 UTC, and
// clients left them only as their keys' own refresh came round, hours later.
// The key server now has one number for all subscribers, the generation, which
// grows whenever it changes the keys for a reason that cannot wait: `GET /gen`
// on it and on its mirror answers with the number and `spread=<seconds>` on two
// lines, and a key's download carries the number it was made for in
// `x-vpn4tv-gen`.
//
// So each key of our server remembers the number of its last download (known),
// and every poll the server is asked (ask: a short wait, any failure is no
// answer and is passed over). A number greater than a key remembers means that
// key is downloaded and put into effect (refresh), after a wait of a random part
// of `spread` so that the clients do not all come at once. A download that fails
// is tried again with a growing pause, not at every poll. A number that is not
// greater, or an answer that is not a number, changes nothing. A key whose
// download carried no number does not take part, and with no such key nobody is
// asked.
//
// A refresh that came for a number is not repeated for it, whatever number its
// own download carried: a server that answers `/gen` ahead of its keys would
// otherwise be asked for the key at every poll.
//
// Electron-free: the timer, the requests and the keys come from the caller.

export interface GenerationAnswer {
  generation: number;
  spreadMs: number;
}

export const GENERATION_POLL_MIN_MS = 180_000;
export const GENERATION_POLL_MAX_MS = 300_000;
const DEFAULT_SPREAD_MS = 120_000;
const MAX_SPREAD_MS = 600_000;
/** The pause before the next try of a download that failed: grows, then stays at half an hour. */
export const GENERATION_RETRY_MS = [60_000, 120_000, 300_000, 600_000, 1_800_000];

/**
 * The answer of `/gen`: a whole number on the first line, `spread=<seconds>` on
 * a later one (120 s without it). Anything else is no answer.
 */
export function parseGeneration(text: string): GenerationAnswer | null {
  const lines = text.trim().split(/\r?\n/u).map((line) => line.trim());
  const first = lines[0] ?? "";
  if (!/^[0-9]{1,15}$/u.test(first)) {
    return null;
  }
  let spreadMs = DEFAULT_SPREAD_MS;
  for (const line of lines.slice(1)) {
    const match = /^spread=([0-9]{1,9})$/u.exec(line);
    if (match) {
      spreadMs = Math.min(Number(match[1]) * 1000, MAX_SPREAD_MS);
      break;
    }
  }
  return { generation: Number(first), spreadMs };
}

/** The number of a key's download from its `x-vpn4tv-gen` header, null without one. */
export function generationOfHeader(value: string | null): number | null {
  const text = value?.trim() ?? "";
  return /^[0-9]{1,15}$/u.test(text) ? Number(text) : null;
}

export interface GenerationWatchOptions {
  schedule: (delayMs: number, action: () => void) => void;
  /** A random wait in 0..untilMs. */
  random: (untilMs: number) => number;
  ask: () => Promise<GenerationAnswer | null>;
  /** The keys of our server: id → the number its last download carried. */
  known: () => Map<string, number>;
  /** Download the key and put it into effect; whether the download came. */
  refresh: (id: string) => Promise<boolean>;
  pollMs?: () => number;
  now?: () => number;
}

interface KeyState {
  /** The number a refresh is under way or has come for. */
  handled: number;
  pending: boolean;
  failures: number;
  notBefore: number;
}

export class GenerationWatch {
  private readonly keys = new Map<string, KeyState>();
  private readonly pollMs: () => number;
  private readonly now: () => number;

  constructor(private readonly options: GenerationWatchOptions) {
    this.pollMs =
      options.pollMs ??
      (() => GENERATION_POLL_MIN_MS + Math.random() * (GENERATION_POLL_MAX_MS - GENERATION_POLL_MIN_MS));
    this.now = options.now ?? (() => Date.now());
  }

  start(): void {
    this.options.schedule(this.pollMs(), () => {
      void this.poll();
    });
  }

  /** One poll and the next one scheduled; the returned promise is for tests. */
  async poll(): Promise<void> {
    try {
      await this.look();
    } catch {
      // Passed over: the next poll looks again.
    } finally {
      this.start();
    }
  }

  private async look(): Promise<void> {
    const remembered = this.options.known();
    for (const id of [...this.keys.keys()]) {
      if (!remembered.has(id)) {
        this.keys.delete(id);
      }
    }
    if (remembered.size === 0) {
      return;
    }
    const answer = await this.options.ask();
    if (answer === null) {
      return;
    }
    for (const [id, number] of remembered) {
      let key = this.keys.get(id);
      if (key === undefined) {
        key = { handled: 0, pending: false, failures: 0, notBefore: 0 };
        this.keys.set(id, key);
      }
      if (answer.generation <= number || (answer.generation <= key.handled && key.failures === 0)) {
        continue;
      }
      if (key.pending || this.now() < key.notBefore) {
        continue;
      }
      key.pending = true;
      const generation = answer.generation;
      this.options.schedule(this.options.random(answer.spreadMs), () => {
        void this.fetch(id, generation);
      });
    }
  }

  /** The promise is for tests. */
  async fetch(id: string, generation: number): Promise<void> {
    let came = false;
    try {
      came = await this.options.refresh(id);
    } catch {
      came = false;
    }
    const key = this.keys.get(id);
    if (key === undefined) {
      return;
    }
    key.pending = false;
    key.handled = generation;
    if (came) {
      key.failures = 0;
      key.notBefore = 0;
    } else {
      key.notBefore = this.now() + GENERATION_RETRY_MS[Math.min(key.failures, GENERATION_RETRY_MS.length - 1)];
      key.failures += 1;
    }
  }
}
