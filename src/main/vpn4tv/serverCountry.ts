// VPN4TV: the country a server's name points at, as an ISO 3166 code: a flag in
// the name («🇳🇱 Amsterdam»), or the code it starts with, as our own servers are
// named («DE21N · 960663»), «NL-2», «UK 1». The window has the same
// (dashboard/src/lib/serverCountry.ts); as ServerCountry.kt on Android.

const REGIONAL_A = 0x1f1e6;
const LEADING = /^([A-Z]{2})(?=[0-9\s\-_.·|,:/()[\]]|$)/u;
/** A protocol more often than a country, and regions that are no countries. */
const NOT_COUNTRIES = new Set(["SS", "EU", "EZ", "UN", "QO", "XA", "XB", "ZZ"]);

/** A code no country has comes back as it went in. */
const known = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });

function isCountry(code: string): boolean {
  try {
    return /^[A-Z]{2}$/u.test(code) && !NOT_COUNTRIES.has(code) && known.of(code) !== undefined;
  } catch {
    return false;
  }
}

export function serverCountry(tag: string): string | null {
  const letters = [...tag].map((symbol) => (symbol.codePointAt(0) ?? 0) - REGIONAL_A);
  for (let at = 0; at + 1 < letters.length; at++) {
    const [first, second] = [letters[at], letters[at + 1]];
    if (first >= 0 && first < 26 && second >= 0 && second < 26) {
      const code = String.fromCharCode(65 + first, 65 + second);
      return isCountry(code) ? code : null;
    }
  }
  const lead = LEADING.exec(tag.trim())?.[1];
  const code = lead === "UK" ? "GB" : lead;
  return code !== undefined && isCountry(code) ? code : null;
}

export function countryName(code: string, language: string): string {
  try {
    return new Intl.DisplayNames([language], { type: "region" }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** Countries by name with their servers by name, «DE2» before «DE10»; «auto» and those without a country are not among them. */
export function byCountry<T>(
  items: readonly T[],
  tagOf: (item: T) => string,
  language: string,
): { countries: { code: string; name: string; items: T[] }[]; others: T[] } {
  const compare = new Intl.Collator(language, { numeric: true }).compare;
  const found = new Map<string, T[]>();
  const others: T[] = [];
  for (const item of items) {
    const code = serverCountry(tagOf(item));
    if (code === null) {
      others.push(item);
    } else {
      found.set(code, [...(found.get(code) ?? []), item]);
    }
  }
  const sorted = (list: T[]): T[] => [...list].sort((a, b) => compare(tagOf(a), tagOf(b)));
  return {
    countries: [...found]
      .map(([code, list]) => ({ code, name: countryName(code, language), items: sorted(list) }))
      .sort((a, b) => compare(a.name, b.name)),
    others: sorted(others),
  };
}
