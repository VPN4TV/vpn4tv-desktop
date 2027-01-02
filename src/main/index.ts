import { app, BrowserWindow, crashReporter, dialog, ipcMain, screen, session, shell } from "electron";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";

import {
  APP_TITLE_BAR_OVERLAY,
  DEEP_LINK_IMPORT,
  PROFILE_FILE_IMPORT,
  UPDATES_PRESENT,
} from "../shared/ipc";
import type { DeepLinkImport, ProfileFileImport, TitleBarOverlayColors } from "../shared/ipc";
import { configureApplicationPaths } from "./applicationPaths";
import {
  archiveNativeCrashDumps,
  captureRuntimeCrash,
} from "./appReports";
import type { RuntimeCrashCaptureResult } from "./appReports";
import { registerApplication } from "./application";
import { registerDaemonBridge } from "./bridge";
import { registerCore } from "./core";
import { settingsDatabase } from "./database";
import { developmentRendererURL, developmentSwitchValue } from "./development";
import { hasLoginItemArgument, migrateLoginItem, wasOpenedAtLogin } from "./loginItem";
import { registerMacMove } from "./macMove";
import { registerPreferences } from "./preferences";
import { registerOpenConnectBrowser } from "./openConnectBrowser";
import { registerProfileEditorWindows } from "./profileEditorWindows";
import { scheduleCrashReportUpload, uploadPendingCrashReports } from "./crashUpload";
import { watchSession } from "./session";
import { registerSupportReportRetries } from "./vpn4tv/supportReport";
import { recordProcessGone, watchProcessGone } from "./processGone";
import { importPastedContent, registerProfiles, startSelectedProfile } from "./profiles";
import { registerOnboarding } from "./vpn4tv/onboardingService";
import { autoConnectEnabled } from "./vpn4tv";
import { registerSetup } from "./repair";
import { registerReports } from "./reports";
import { resourcePath } from "./resources";
import { registerServers } from "./servers";
import {
  registerSettings,
  saveMainWindowState,
  storedMainWindowState,
  trayEnabled,
  trayInBackground,
} from "./settings";
import { daemonState } from "./state";
import { initializeTray, updateTrayVisibility } from "./tray";
import { registerUpdates, runStartupUpdateCheck } from "./updates";
import { prepareTrayMenuWindow, showTrayMenu } from "./trayMenu";
import { registerTerminalWindows } from "./terminalWindows";
import { applyTitleBarOverlayColors, titleBarOverlay } from "./titleBarOverlay";
import {

  MAIN_WINDOW_MINIMUM_HEIGHT,
  MAIN_WINDOW_MINIMUM_WIDTH,
  restoredMainWindowBounds,
} from "./windowState";

let handlingFatalError = false;

function fatalErrorMessage(error: unknown, capture: RuntimeCrashCaptureResult): string {
  const errorObject = error instanceof Error ? error : new Error(String(error));
  const reason = `${errorObject.name}: ${errorObject.message}`;
  if (capture.reportPath !== null) {
    return `sing-box stopped unexpectedly.\n\n${reason}\n\nCrash report:\n${capture.reportPath}`;
  }
  return `sing-box stopped unexpectedly.\n\n${reason}\n\nThe crash report could not be saved:\n${capture.saveError ?? "unknown error"}`;
}

function handleFatal(kind: string, error: unknown): never {
  if (handlingFatalError) {
    process.exit(1);
  }
  handlingFatalError = true;
  const capture = captureRuntimeCrash(kind, error);
  const message = fatalErrorMessage(error, capture);
  try {
    dialog.showErrorBox("VPN4TV", message);
  } catch (dialogError) {
    process.stderr.write(`${message}\n\nFailed to show the error dialog: ${String(dialogError)}\n`);
  }
  process.exit(1);
}
process.on("uncaughtException", (error) => handleFatal("uncaughtException", error));
process.on("unhandledRejection", (reason) => handleFatal("unhandledRejection", reason));

// VPN4TV: the update test runs next to an installed copy: its own data, so the
// single-instance lock does not hand it over to that copy.
configureApplicationPaths(
  developmentSwitchValue("user-data") ||
    (process.env.VPN4TV_UPDATE_AUTOINSTALL === "1" ? join(app.getPath("appData"), "VPN4TV-update-test") : ""),
);

crashReporter.start({ submitURL: "", uploadToServer: false, compress: false });

// VPN4TV: name the process behind each native dump, and send a crashed child
// process's dump without waiting for the next launch (the app may run for weeks).
let crashArchiveTimer: NodeJS.Timeout | null = null;
watchProcessGone(() => {
  if (crashArchiveTimer !== null) {
    return;
  }
  // The crash reporter finishes the dump before the process is reported gone;
  // the wait is a margin, and gathers a crash that takes others along.
  crashArchiveTimer = setTimeout(() => {
    crashArchiveTimer = null;
    archiveNativeCrashDumps();
    void uploadPendingCrashReports();
  }, 15_000);
});

const testScriptPath = developmentSwitchValue("test-script");

function createWindow(): BrowserWindow {
  const restoredState = process.platform === "win32" ? storedMainWindowState() : undefined;
  const restoredBounds =
    process.platform === "win32"
      ? restoredMainWindowBounds(
          restoredState,
          screen.getAllDisplays().map((display) => display.workArea),
          screen.getPrimaryDisplay().workArea,
        )
      : undefined;
  const window = new BrowserWindow({
    x: restoredBounds?.x,
    y: restoredBounds?.y,
    width: restoredBounds?.width ?? 1280,
    height: restoredBounds?.height ?? 800,
    minWidth: Math.min(
      MAIN_WINDOW_MINIMUM_WIDTH,
      restoredBounds?.width ?? MAIN_WINDOW_MINIMUM_WIDTH,
    ),
    minHeight: Math.min(
      MAIN_WINDOW_MINIMUM_HEIGHT,
      restoredBounds?.height ?? MAIN_WINDOW_MINIMUM_HEIGHT,
    ),
    show: false,
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "hidden",
    trafficLightPosition: process.platform === "darwin" ? { x: 18, y: 19 } : undefined,
    titleBarOverlay: titleBarOverlay(),
    icon: process.platform === "linux" ? resourcePath("icons", "512x512.png") : undefined,
    webPreferences: {
      preload: join(import.meta.dirname, "../preload/index.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: !testScriptPath,
    },
  });
  if (process.platform === "win32") {
    registerMainWindowStatePersistence(window, restoredState?.maximized === true);
  }
  window.once("ready-to-show", () => {
    if (restoredState?.maximized === true) {
      window.maximize();
    }
    window.show();
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://") || url.startsWith("http://")) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (url !== window.webContents.getURL()) {
      event.preventDefault();
    }
  });
  window.webContents.on("preload-error", (_event, preloadPath, error) => {
    handleFatal(
      "main-window-preload-error",
      new Error(`preload script failed: ${preloadPath}`, { cause: error }),
    );
  });
  window.webContents.on("render-process-gone", (_event, details) => {
    if (!quitting && details.reason !== "clean-exit") {
      // VPN4TV: before the exit below, so the dump found at the next launch is named.
      recordProcessGone("renderer", details);
      handleFatal(
        "render-process-gone",
        new Error(`renderer ${details.reason} (exit code ${details.exitCode})`),
      );
    }
  });
  const rendererURL = developmentRendererURL();
  let loadPromise: Promise<void>;
  if (rendererURL !== "") {
    loadPromise = window.loadURL(rendererURL);
  } else {
    loadPromise = window.loadFile(join(import.meta.dirname, "../renderer/index.html"));
  }
  void loadPromise.catch((error: unknown) => handleFatal("main-window-load", error));
  attachTestInstrumentation(window);
  mainWindow = window;
  window.on("closed", () => {
    if (mainWindow === window) {
      mainWindow = null;
    }
    maybeQuitAfterWindowClosed();
  });
  return window;
}

let mainWindow: BrowserWindow | null = null;
let terminalWindows: Set<BrowserWindow> | null = null;
let profileEditorWindows: Set<BrowserWindow> | null = null;
let quitting = false;

function maybeQuitAfterWindowClosed() {
  if (
    !quitting &&
    mainWindow === null &&
    !terminalWindows?.size &&
    !profileEditorWindows?.size &&
    !trayInBackground()
  ) {
    app.quit();
  }
}

app.on("before-quit", () => {
  quitting = true;
});

function registerMainWindowStatePersistence(window: BrowserWindow, initiallyMaximized: boolean) {
  let maximized = initiallyMaximized;

  const save = () => {
    const bounds = window.getNormalBounds();
    void saveMainWindowState({ ...bounds, maximized }).catch((error: unknown) => {
      console.error("failed to save the main window state", error);
    });
  };

  window.on("moved", save);
  window.on("resized", save);
  window.on("maximize", () => {
    maximized = true;
    save();
  });
  window.on("unmaximize", () => {
    maximized = false;
    save();
  });
  window.on("close", save);
}

function attachTestInstrumentation(window: BrowserWindow) {
  if (!testScriptPath) {
    return;
  }
  window.webContents.on("console-message", (event) => {
    const text = event.message;
    if (text.startsWith("capture:")) {
      const name = text.slice("capture:".length).trim();
      void window.webContents.capturePage().then((image) => {
        writeFileSync(`/tmp/sbd-verify/${name}.png`, image.toPNG());
        console.log("captured", name);
      });
    }
    if (text.startsWith("note:")) {
      appendFileSync("/tmp/sbd-verify/notes.log", `${text.slice("note:".length)}\n`);
    }
  });
  window.webContents.on("did-finish-load", () => {
    const script = readFileSync(testScriptPath, "utf-8");
    void window.webContents.executeJavaScript(script);
  });
}

function showWindow(): BrowserWindow {
  if (mainWindow !== null && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    mainWindow.show();
    mainWindow.focus();
    return mainWindow;
  }
  return createWindow();
}

// VPN4TV: clicking a server key on a site or in a chat should land in the app,
// the way it does on Android. The parser already understands all of these.
const PROXY_LINK_SCHEMES = [
  "vless",
  "vmess",
  "trojan",
  "ss",
  "ssr",
  "hysteria",
  "hysteria2",
  "hy2",
  "tuic",
  "wg",
  "vpn4tv",
];

function isProxyLink(link: string): boolean {
  const scheme = link.slice(0, link.indexOf(":")).toLowerCase();
  return PROXY_LINK_SCHEMES.includes(scheme);
}

/** The name after "#", which is what these links carry as a label. */
function proxyLinkName(link: string): string {
  const hash = link.indexOf("#");
  if (hash === -1) {
    return "VPN4TV";
  }
  try {
    const name = decodeURIComponent(link.slice(hash + 1)).trim();
    return name === "" ? "VPN4TV" : name;
  } catch {
    return "VPN4TV";
  }
}

function parseImportLink(link: string): DeepLinkImport | null {
  let parsed: URL;
  try {
    parsed = new URL(link);
  } catch {
    return null;
  }
  if (parsed.protocol !== "sing-box:" || parsed.host !== "import-remote-profile") {
    return null;
  }
  const remoteUrl = parsed.searchParams.get("url");
  if (!remoteUrl) {
    return null;
  }
  let name: string;
  try {
    name = decodeURIComponent(parsed.hash.replace(/^#/, ""));
  } catch {
    return null;
  }
  if (name === "") {
    try {
      name = new URL(remoteUrl).host;
    } catch {
      return null;
    }
  }
  return { name, url: remoteUrl };
}

function sendWhenLoaded(channel: string, payload: unknown) {
  const window = showWindow();
  if (window.webContents.isLoading()) {
    window.webContents.once("did-finish-load", () => {
      window.webContents.send(channel, payload);
    });
  } else {
    window.webContents.send(channel, payload);
  }
}

function handleDeepLink(link: string) {
  if (isProxyLink(link)) {
    // Import straight away: the profile list is what the user came for, and
    // the home screen picks the new profile up through its change event.
    showWindow();
    void importPastedContent(proxyLinkName(link), link).catch(() => {});
    return;
  }
  const request = parseImportLink(link);
  if (request === null) {
    return;
  }
  sendWhenLoaded(DEEP_LINK_IMPORT, request);
}

function handleProfileFile(path: string) {
  void readFile(path).then(
    (data) => {
      sendWhenLoaded(PROFILE_FILE_IMPORT, {
        fileName: basename(path),
        data,
      } satisfies ProfileFileImport);
    },
    () => {},
  );
}

function deepLinkFromArguments(argv: string[]): string | undefined {
  return argv.find(
    (argument) => argument.startsWith("sing-box://") || isProxyLink(argument),
  );
}

function profileFileFromArguments(argv: string[]): string | undefined {
  return argv.find((argument) => argument.toLowerCase().endsWith(".bpf"));
}

const singleInstanceLock = app.requestSingleInstanceLock();
if (!singleInstanceLock) {
  app.quit();
} else {
  app.setAsDefaultProtocolClient("sing-box");
  for (const scheme of PROXY_LINK_SCHEMES) {
    app.setAsDefaultProtocolClient(scheme);
  }

  app.on("second-instance", (_event, argv) => {
    const link = deepLinkFromArguments(argv);
    const profileFile = profileFileFromArguments(argv);
    if (!hasLoginItemArgument(argv) || link || profileFile) {
      showWindow();
    }
    if (link) {
      handleDeepLink(link);
    }
    if (profileFile) {
      handleProfileFile(profileFile);
    }
  });

  app.on("open-url", (event, url) => {
    event.preventDefault();
    handleDeepLink(url);
  });

  app.on("open-file", (event, path) => {
    event.preventDefault();
    handleProfileFile(path);
  });

  app.on("window-all-closed", () => {});

  app.on("activate", () => {
    showWindow();
  });

  void app.whenReady().then(async () => {
    session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
      callback(permission === "clipboard-sanitized-write");
    });
    settingsDatabase();
    archiveNativeCrashDumps();
    terminalWindows = registerTerminalWindows(maybeQuitAfterWindowClosed);
    profileEditorWindows = registerProfileEditorWindows(maybeQuitAfterWindowClosed);
    registerApplication(showWindow);
    ipcMain.on(APP_TITLE_BAR_OVERLAY, (event, colors: TitleBarOverlayColors) => {
      if (process.platform === "darwin") {
        return;
      }
      const window = BrowserWindow.fromWebContents(event.sender);
      if (
        window !== null &&
        (window === mainWindow ||
          terminalWindows?.has(window) === true ||
          profileEditorWindows?.has(window) === true)
      ) {
        applyTitleBarOverlayColors(window, colors);
      }
    });
    registerDaemonBridge();
    registerOpenConnectBrowser();
    registerSetup(() => daemonState.retryConnection());
    registerCore();
    registerReports();
    scheduleCrashReportUpload();
    registerPreferences();
    registerOnboarding(__APP_VERSION__);
    registerProfiles();
    registerSupportReportRetries();
    registerServers();
    registerSettings(updateTrayVisibility);
    registerUpdates();
    const link = deepLinkFromArguments(process.argv);
    const profileFile = profileFileFromArguments(process.argv);
    const startInTray =
      wasOpenedAtLogin() && trayEnabled() && trayInBackground() && !link && !profileFile;
    migrateLoginItem();
    if (!startInTray) {
      createWindow();
    }
    initializeTray(showWindow);
    watchSession(showWindow);
    updateTrayVisibility(trayEnabled());
    // VPN4TV: auto-connect on launch when the user asked for it. Best effort —
    // a failure here must not stop the app from opening.
    if (autoConnectEnabled()) {
      void startSelectedProfile().catch(() => {});
    }
    if (testScriptPath) {
      const workArea = screen.getPrimaryDisplay().workArea;
      const anchor = {
        x: workArea.x + Math.round(workArea.width / 2),
        y: workArea.y + workArea.height + 8,
        width: 0,
        height: 0,
      };
      attachTestInstrumentation(prepareTrayMenuWindow(anchor));
      void showTrayMenu(anchor);
    }
    if (link) {
      handleDeepLink(link);
    }
    if (profileFile) {
      handleProfileFile(profileFile);
    }
    void runStartupUpdateCheck(() => sendWhenLoaded(UPDATES_PRESENT, null));
    registerMacMove(() => mainWindow);
  });
}
