// VPN4TV: «Quit» of this program (vpn4tv/leaving.ts).

import { BrowserWindow, app, powerMonitor } from "electron";

import { managedService } from "./daemon";
import { stopByUser } from "./serviceActions";
import { daemonState } from "./state";
import { Leaving } from "./vpn4tv/leaving";

const leaving = new Leaving({
  stop: async () => {
    if (managedService !== null && daemonState.connection.phase === "connected") {
      await stopByUser();
    }
  },
  hide: () => {
    for (const window of BrowserWindow.getAllWindows()) {
      window.hide();
    }
  },
  quit: () => app.quit(),
  patience: 5_000,
});

/** A person quits, and the VPN goes off with the program. */
export function quitByUser(): void {
  leaving.byUser();
}

/** The program ends for another one to take its place: the VPN is left as it is. */
export function handOver(): void {
  leaving.handOver();
}

/**
 * macOS and Linux: the menu, the Dock and Ctrl+Q ask in the system's own way,
 * and that is only heard of here. Nobody's wish are the end of the session and a
 * signal: with one the Linux package closes the window of the version before.
 */
export function watchQuit(): void {
  if (process.platform === "win32") {
    return;
  }
  powerMonitor.on("shutdown", handOver);
  for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) {
    process.on(signal, () => {
      handOver();
      app.quit();
    });
  }
  app.on("before-quit", (event) => {
    if (!leaving.mayQuit()) {
      event.preventDefault();
    }
  });
}
