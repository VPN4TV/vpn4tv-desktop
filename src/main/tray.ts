import { Menu, Tray, app, nativeImage, screen } from "electron";
import type { MenuItemConstructorOptions, NativeImage, Rectangle } from "electron";

import { ServiceStatus_Type } from "../shared/gen/daemon/started_service_pb";
import type { Group, GroupItem } from "../shared/gen/daemon/started_service_pb";
import { desktopLanguageFromLocale, translateDesktop } from "../shared/translations";
import type { DesktopMessageKey } from "../shared/translations";
import { startedService } from "./daemon";
import { preferredLocale } from "./locale";
import { onPreferenceChanged } from "./preferences";
import { onProfilesChanged, profilesState, selectProfile } from "./profiles";
import { quitByUser } from "./quit";
import { resourcePath } from "./resources";
import { fastest, serverGroup, startByUser, stopByUser, switchServer } from "./serviceActions";
import { daemonState } from "./state";
import { destroyTrayMenuWindow, prepareTrayMenuWindow, showTrayMenu } from "./trayMenu";
import { TraySpeed } from "./traySpeed";
import { byCountry } from "./vpn4tv/serverCountry";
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

/** VPN4TV: pale while the VPN is off. */
function iconFile(): string {
  const on = daemonState.status === ServiceStatus_Type.STARTED;
  switch (process.platform) {
    case "darwin":
      return on ? "trayTemplate.png" : "trayOffTemplate.png";
    case "win32":
      return on ? "tray.ico" : "tray-off.ico";
    default:
      return on ? "tray.png" : "tray-off.png";
  }
}

function iconImage(file: string): NativeImage {
  const icon = nativeImage.createFromPath(resourcePath(file));
  if (process.platform === "darwin") {
    icon.setTemplateImage(true);
  }
  return icon;
}

const speed = new TraySpeed(
  (size) => translate("{size}/s").replace("{size}", size),
  () => showState(),
);

/** VPN4TV: what the pointer over the icon says: the state, the server while there is one, and how fast it goes. */
function tip(): string {
  const on = daemonState.status === ServiceStatus_Type.STARTED;
  const state = translate(
    on
      ? "Connected"
      : daemonState.status === ServiceStatus_Type.STARTING
        ? "Connecting"
        : daemonState.status === ServiceStatus_Type.STOPPING
          ? "Disconnecting"
          : "Disconnected",
  );
  const group = on ? serverGroup() : null;
  const chosen = group?.items.find((item) => item.tag === group.selected);
  const server =
    chosen === undefined
      ? []
      : [`${serverName(chosen)}${chosen.urlTestDelay > 0 ? ` · ${chosen.urlTestDelay}ms` : ""}`];
  return [`VPN4TV — ${state}`, ...server, ...(on ? speed.lines : [])].join("\n");
}

let shownIcon = "";

function showState() {
  const file = iconFile();
  x11Tray?.show(file, tip());
  if (tray === null) {
    return;
  }
  if (file !== shownIcon) {
    shownIcon = file;
    tray.setImage(iconImage(file));
  }
  tray.setToolTip(tip());
}

/** «auto» is a group of its own: the server it has chosen is what matters. */
function serverName(item: GroupItem): string {
  const inside = daemonState.groups.find((group) => group.tag === item.tag);
  return inside === undefined || inside.selected === ""
    ? item.tag
    : translate("Auto — {server}").replace("{server}", inside.selected);
}

function serverItem(group: Group, item: GroupItem, name = serverName(item)): MenuItemConstructorOptions {
  return {
    label: item.urlTestDelay > 0 ? `${name} (${item.urlTestDelay}ms)` : name,
    type: "radio",
    checked: item.tag === group.selected,
    click: () => ignoreErrors(switchServer(group.tag, item.tag)),
  };
}

/** VPN4TV: either «auto» or a country that opens into its servers; empty for a key whose servers name none. */
function countriesMenu(): MenuItemConstructorOptions[] {
  const group = serverGroup();
  if (group === null) {
    return [];
  }
  const isAuto = (item: GroupItem) => item.type === "urltest";
  const { countries, others } = byCountry(
    group.items.filter((item) => !isAuto(item)),
    (item) => item.tag,
    desktopLanguageFromLocale(preferredLocale()),
  );
  if (countries.length === 0) {
    return [];
  }
  const chosen = countries.find((country) => country.items.some((item) => item.tag === group.selected));
  const servers = (name: string, items: GroupItem[]): MenuItemConstructorOptions => {
    if (items.length === 1) {
      return serverItem(group, items[0], `${name} — ${items[0].tag}`);
    }
    const best = fastest(items);
    return {
      label: name,
      submenu: [
        {
          label: `${translate("The fastest")}${best.urlTestDelay > 0 ? ` (${best.urlTestDelay}ms)` : ""}`,
          click: () => ignoreErrors(switchServer(group.tag, best.tag)),
        },
        { type: "separator" },
        ...items.map((item) => serverItem(group, item)),
      ],
    };
  };
  return [
    ...group.items.filter(isAuto).map((item) => serverItem(group, item)),
    {
      label: chosen === undefined ? translate("Country") : `${chosen.name} — ${group.selected}`,
      submenu: [
        ...countries.map(({ name, items }) => servers(name, items)),
        ...(others.length > 0 ? [servers(translate("Others"), others)] : []),
      ],
    },
  ];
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
          click: () => ignoreErrors(switchServer(group.tag, item.tag)),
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
      click: () => ignoreErrors(stopByUser()),
    });
  } else {
    template.push({
      label: translate("Start"),
      enabled: daemonState.connection.phase === "connected",
      click: () => ignoreErrors(startByUser()),
    });
  }
  template.push({ type: "separator" });
  const countries = started ? countriesMenu() : [];
  template.push(...countries);
  const groups = started ? daemonState.groups.filter((group) => group.selectable).length : 0;
  // The countries are the one group of a key of ours; a configuration of one's own may have more.
  if (groups > (countries.length > 0 ? 1 : 0)) {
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
  template.push({ label: translate("Quit"), click: () => quitByUser() });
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
  daemonState.on("change", showState);
  onPreferenceChanged((name) => {
    if (name === "language") {
      showState();
    }
  });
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
  shownIcon = iconFile();
  tray = new Tray(iconImage(shownIcon));
  tray.setToolTip(tip());
  // Windows and macOS only: the icon of Linux does not tell of the pointer.
  tray.on("mouse-move", () => speed.look());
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
    currentTray = new X11Tray(
      () => {
        void showTrayMenu(cursorAnchor());
      },
      iconFile(),
      tip(),
    );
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
