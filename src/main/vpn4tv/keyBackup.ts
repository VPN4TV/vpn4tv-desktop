// VPN4TV: all the keys in one file, for another computer or for this one after
// its system was installed anew. The same file as of the program for Windows.

export interface KeptKey {
  name: string;
  /** A link stays one; what was pasted goes along as it was. */
  key: string;
}

export function writeKeys(keys: readonly KeptKey[]): string {
  return JSON.stringify({ vpn4tvKeys: 1, keys }, null, 2);
}

/** The keys of such a file; null when the text is something else. */
export function readKeys(text: string): KeptKey[] | null {
  if (!text.includes('"vpn4tvKeys"')) {
    return null;
  }
  try {
    const parsed = JSON.parse(text) as { keys?: unknown };
    if (!Array.isArray(parsed.keys)) {
      return null;
    }
    return (parsed.keys as unknown[]).flatMap((entry) => {
      const { name, key } = (entry ?? {}) as { name?: unknown; key?: unknown };
      return typeof key === "string" && key !== "" ? [{ name: typeof name === "string" ? name : "", key }] : [];
    });
  } catch {
    return null;
  }
}
