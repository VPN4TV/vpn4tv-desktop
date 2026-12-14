import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

export function findBoxDirectory(): string {
  const candidates = [
    // VPN4TV: VPN4TV_CORE names the core to build from, as scripts/build-daemon.sh
    // takes it: a release is built from a checkout of its own commit while the
    // main working tree goes on to something else (2026-12-14: a package built
    // during an edit there took the unfinished code).
    ...(process.env.VPN4TV_CORE ? [path.resolve(repositoryRoot, process.env.VPN4TV_CORE)] : []),
    // VPN4TV: our fork first — it carries the embedded bridges and the
    // vpn4tv config key the desktop daemon needs.
    path.resolve(repositoryRoot, "../sing-box-xhttp"),
    path.resolve(repositoryRoot, "../.."),
    path.resolve(repositoryRoot, "../sing-box"),
  ];
  for (const candidate of candidates) {
    try {
      const moduleContent = fs.readFileSync(
        path.join(candidate, "go.mod"),
        "utf-8",
      );
      if (/^module github\.com\/sagernet\/sing-box$/m.test(moduleContent)) {
        return candidate;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }
  throw new Error(`sing-box source not found in: ${candidates.join(", ")}`);
}
