import { Menu, Tray, app, nativeImage, screen } from "electron";
import type { MenuItemConstructorOptions, NativeImage, Rectangle } from "electron";

import { ServiceStatus_Type } from "../shared/gen/daemon/started_service_pb";
import { desktopLanguageFromLocale, translateDesktop } from "../shared/translations";
import type { DesktopMessageKey } from "../shared/translations";
import { managedService, startedService } from "./daemon";
import { preferredLocale } from "./locale";
import { onPreferenceChanged } from "./preferences";
import { onProfilesChanged, profilesState, selectProfile, startSelectedProfile } from "./profiles";
import { resourcePath } from "./resources";
import { daemonState } from "./state";
import { destroyTrayMenuWindow, prepareTrayMenuWindow, showTrayMenu } from "./trayMenu";
import { X11Tray } from "./x11Tray";

let tray: Tray | null = null;
let x11Tray: X11Tray | null = null;
let openWindow: () => void = () => {};

function usesX11Tray(): boolean {
  if (process.platform !== "linux") {
    return false;
  }
  const ozonePlatform = app.commandLine.getSwitchValue("ozone-platform");
  if (ozonePlatform === "x11") {
    return true;
  }
  if (ozonePlatform === "wayland") {
    return false;
  }
  const sessionType = process.env.XDG_SESSION_TYPE?.toLowerCase() ?? "";
  return (
    sessionType === "x11" ||
    (sessionType === "" &&
      process.env.DISPLAY !== undefined &&
      process.env.WAYLAND_DISPLAY === undefined)
  );
}

function cursorAnchor(): Rectangle {
  const cursor = screen.getCursorScreenPoint();
  return { x: cursor.x, y: cursor.y, width: 0, height: 0 };
}

function translate(key: DesktopMessageKey): string {
  return translateDesktop(desktopLanguageFromLocale(preferredLocale()), key);
}

function ignoreErrors(promise: Promise<unknown> | undefined) {
  void promise?.catch((error) => {
    console.error("tray action:", error);
  });
}

function groupsSubmenu(): MenuItemConstructorOptions[] {
  const selectableGroups = daemonState.groups.filter((group) => group.selectable);
  const items: MenuItemConstructorOptions[] = [
    {
      label: translate("URLTest All"),
      click: () => {
        for (const group of selectableGroups) {
          ignoreErrors(startedService?.uRLTest({ outboundTag: group.tag }));
        }
      },
    },
    {
      label: translate("Close All Connections"),
      click: () => ignoreErrors(startedService?.closeAllConnections({})),
    },
    { type: "separator" },
  ];
  for (const group of selectableGroups) {
    items.push({
      label: group.tag,
      submenu: [
        {
          label: translate("URLTest"),
          click: () => ignoreErrors(startedService?.uRLTest({ outboundTag: group.tag })),
        },
        { type: "separator" },
        ...group.items.map((item) => ({
          label: item.urlTestDelay > 0 ? `${item.tag} (${item.urlTestDelay}ms)` : item.tag,
          type: "radio" as const,
          checked: item.tag === group.selected,
          // A real switch also closes the open connections: the core leaves them on the server they were
          // opened through (as dashboard api switchServer and Android ServersScreen.selectServer).
          click: () => {
            if (item.tag === group.selected) return;
            ignoreErrors(
              startedService
                ?.selectOutbound({ groupTag: group.tag, outboundTag: item.tag })
                .then(() => startedService?.closeAllConnections({})),
            );
          },
        })),
      ],
    });
  }
  return items;
}

function buildTrayTemplate(): MenuItemConstructorOptions[] {
  const started = daemonState.status === ServiceStatus_Type.STARTED;
  const { selectedId, profiles } = profilesState();
  const template: MenuItemConstructorOptions[] = [{ label: "VPN4TV", enabled: false }];
  // VPN4TV: a start that is under way can be ended too.
  if (started || daemonState.status === ServiceStatus_Type.STARTING) {
    template.push({
      label: translate("Stop"),
      click: () => {
        daemonState.noteStopRequested();
        ignoreErrors(managedService?.stopService({}));
      },
    });
  } else {
    template.push({
      label: translate("Start"),
      enabled: daemonState.connection.phase === "connected",
      click: () => ignoreErrors(startSelectedProfile()),
    });
  }
  template.push({ type: "separator" });
  if (started && daemonState.groups.some((group) => group.selectable)) {
    template.push({ label: translate("Group"), submenu: groupsSubmenu() });
  }
  template.push({
    label: translate("Profiles"),
    submenu:
      profiles.length === 0
        ? [{ label: translate("No profiles"), enabled: false }]
        : profiles.map((profile) => ({
            label: profile.name,
            type: "radio" as const,
            checked: profile.id === selectedId,
            click: () => ignoreErrors(selectProfile(profile.id)),
          })),
  });
  template.push({ type: "separator" });
  template.push({ label: translate("Open"), click: () => openWindow() });
  template.push({ label: translate("Quit"), click: () => app.quit() });
  return template;
}

export function rebuildTrayMenu() {
  // Electron's Windows context menu suppresses the tray click events used by
  // the custom menu window.
  if (tray === null || process.platform === "win32") {
    return;
  }
  tray.setContextMenu(Menu.buildFromTemplate(buildTrayTemplate()));
}

export function initializeTray(open: () => void) {
  openWindow = open;
  if (process.platform !== "win32") {
    daemonState.on("change", rebuildTrayMenu);
    onProfilesChanged(rebuildTrayMenu);
    onPreferenceChanged((name) => {
      if (name === "language") {
        rebuildTrayMenu();
      }
    });
  }
  daemonState.start();
}

function createElectronTray() {
  let icon: NativeImage;
  if (process.platform === "darwin") {
    icon = nativeImage.createFromPath(resourcePath("trayTemplate.png"));
    icon.setTemplateImage(true);
  } else {
    icon = nativeImage.createFromPath(
      resourcePath(process.platform === "win32" ? "tray.ico" : "tray.png"),
    );
  }
  tray = new Tray(icon);
  tray.setToolTip("VPN4TV");
  if (process.platform === "win32") {
    prepareTrayMenuWindow(tray.getBounds());
    const popMenu = (bounds: Rectangle) => {
      void showTrayMenu(bounds);
    };
    tray.on("click", (_event, bounds) => popMenu(bounds));
    tray.on("right-click", (_event, bounds) => popMenu(bounds));
    return;
  }
  rebuildTrayMenu();
}

export function updateTrayVisibility(enabled: boolean) {
  if (!enabled) {
    tray?.destroy();
    tray = null;
    x11Tray?.destroy();
    x11Tray = null;
    destroyTrayMenuWindow();
    return;
  }
  if (tray !== null || x11Tray !== null) {
    return;
  }
  if (!usesX11Tray()) {
    createElectronTray();
    return;
  }
  prepareTrayMenuWindow(cursorAnchor());
  let currentTray: X11Tray;
  try {
    currentTray = new X11Tray(() => {
      void showTrayMenu(cursorAnchor());
    });
  } catch (error: unknown) {
    console.error("failed to create X11 tray:", error);
    destroyTrayMenuWindow();
    createElectronTray();
    return;
  }
  x11Tray = currentTray;
  void currentTray.ready.catch((error: unknown) => {
    if (x11Tray !== currentTray) {
      return;
    }
    console.error("failed to initialize X11 tray:", error);
    currentTray.destroy();
    x11Tray = null;
    destroyTrayMenuWindow();
    createElectronTray();
  });
}
