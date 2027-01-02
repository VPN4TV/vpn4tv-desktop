// VPN4TV: what the app can be told from outside: by its icon on the taskbar or in
// the dock, by a shortcut of one's own, by a script. As Orders of the program for
// Windows.

const ALL = ["--connect", "--disconnect", "--toggle", "--server", "--add", "--paste"] as const;

export type Order = (typeof ALL)[number];

export interface GivenOrder {
  order: Order;
  with: string | null;
}

/** «--server» has the name of a server, of a country, or «auto» behind it, «--add» may have a key. */
export function ordersIn(argv: readonly string[]): GivenOrder[] {
  const found: GivenOrder[] = [];
  for (let at = 0; at < argv.length; at++) {
    const order = ALL.find((known) => known === argv[at]);
    if (order === undefined) {
      continue;
    }
    const next = argv[at + 1];
    const given = (order === "--server" || order === "--add") && next !== undefined && !next.startsWith("--") ? next : null;
    found.push({ order, with: given });
    if (given !== null) {
      at++;
    }
  }
  return found;
}

/**
 * A link somebody has clicked. Windows writes a slash behind the first part of
 * one that has no other: «vpn4tv://aGk#Name» comes as «vpn4tv://aGk/#Name», and
 * in a key of base64 that is a letter too many.
 */
export function clickedLink(argument: string): string {
  return argument.replace(/^([a-z][a-z0-9+.-]*:\/\/[^/?#]+)\/(?=[?#]|$)/iu, "$1");
}

/** It is done without the window coming to the front. */
export function isQuiet(order: Order): boolean {
  return order !== "--add" && order !== "--paste";
}
