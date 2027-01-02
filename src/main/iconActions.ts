// VPN4TV: what the icon on the taskbar of Windows and in the dock of macOS offers
// without the window. On Linux the package's desktop entry has the same
// (electron-builder.yml, desktopActions).

import { Menu, app } from "electron";

import { ServiceStatus_Type } from "../shared/gen/daemon/started_service_pb";
import { type DesktopMessageKey, desktopLanguageFromLocale, translateDesktop } from "../shared/translations";
import { preferredLocale } from "./locale";
import { onPreferenceChanged } from "./preferences";
import { startByUser, stopByUser } from "./serviceActions";
import { daemonState } from "./state";

function translate(key: DesktopMessageKey): string {
  return translateDesktop(desktopLanguageFromLocale(preferredLocale()), key);
}

function showForWindows(): void {
  const task = (title: DesktopMessageKey, order: string): Electron.Task => ({
    program: process.execPath,
    arguments: order,
    iconPath: process.execPath,
    iconIndex: 0,
    title: translate(title),
    description: "",
  });
  app.setUserTasks([task("Connect or disconnect", "--toggle"), task("Add Key", "--add"), task("Paste key", "--paste")]);
}

function showForMac(): void {
  const on = daemonState.status === ServiceStatus_Type.STARTED || daemonState.status === ServiceStatus_Type.STARTING;
  app.dock?.setMenu(
    Menu.buildFromTemplate([
      {
        label: translate(on ? "Disconnect" : "Connect"),
        enabled: daemonState.connection.phase === "connected",
        click: () => void (on ? stopByUser() : startByUser()).catch(() => {}),
      },
    ]),
  );
}

export function registerIconActions(): void {
  if (process.platform === "linux") {
    return;
  }
  const show = process.platform === "win32" ? showForWindows : showForMac;
  if (process.platform === "darwin") {
    daemonState.on("change", show);
  }
  onPreferenceChanged((name) => {
    if (name === "language") {
      show();
    }
  });
  show();
}
