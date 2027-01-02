// VPN4TV: the move to the new program for the Mac (github.com/VPN4TV/vpn4tv-apple).
//
// It cannot come as an update: Squirrel.Mac takes only this very program signed
// as this one is, and the new one is another program, signed by the company. So
// this one offers it, puts it into Applications, hands the keys over and opens
// it, and removes itself only when asked to, once the new one works. Whoever
// stays is asked once a week at most, and never again once told so; a Mac older
// than macOS 13, where the new program does not run, is not asked at all.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { app, BrowserWindow, dialog, Menu, MenuItem, net, shell } from "electron";

import { desktopLanguageFromLocale, translateDesktop } from "../shared/translations";
import type { DesktopMessageKey } from "../shared/translations";
import { managedService } from "./daemon";
import { Preference, setPreference } from "./database";
import { preferredLocale } from "./locale";
import { setOpenAtLogin } from "./loginItem";
import { profilesState } from "./profiles";
import { handOver } from "./quit";
import { runElevatedServiceCommand } from "./repair";
import {
  asksAgain,
  isNewApp,
  keysToMove,
  megabytes,
  NEW_APP_FEED,
  NEW_APP_PATH,
  NEW_APP_REQUIREMENT,
  readNewAppFeed,
  runsNewApp,
} from "./vpn4tv/macMovePlan";
import type { NewApp } from "./vpn4tv/macMovePlan";

const run = promisify(execFile);
const FEED_TIMEOUT_MILLISECONDS = 15_000;
const SITE = "https://vpn4tv.com/desktop";

const parseTime = (value: unknown) => (typeof value === "number" ? value : null);
const askedAtPreference = new Preference<number | null>("vpn4tv-mac-move-asked-at", null, parseTime);
const neverPreference = new Preference<boolean>("vpn4tv-mac-move-never", false, (value) => value === true);
/** The new program has been opened with the keys: what is left is this one's removal. */
const movedPreference = new Preference<boolean>("vpn4tv-mac-moved", false, (value) => value === true);

function translate(key: DesktopMessageKey): string {
  return translateDesktop(desktopLanguageFromLocale(preferredLocale()), key);
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((done) => setTimeout(done, milliseconds));
}

let busy = false;

/**
 * The item of the app's menu, and the question at the first look at a window:
 * a start at login into the menu bar asks nothing.
 */
export function registerMacMove(mainWindow: () => BrowserWindow | null): void {
  if (process.platform !== "darwin" || !app.isPackaged || !runsNewApp(process.getSystemVersion())) {
    return;
  }
  if (movedPreference.get()) {
    // index.ts has just taken the links for this program, as at every launch.
    app.removeAsDefaultProtocolClient("vpn4tv");
  }
  const menu = Menu.getApplicationMenu();
  menu?.items[0]?.submenu?.insert(
    1,
    new MenuItem({
      label: `${translate("Move to the New VPN4TV")}…`,
      click: () => void begin(mainWindow(), true),
    }),
  );
  if (menu) {
    Menu.setApplicationMenu(menu);
  }
  app.once("browser-window-focus", () => {
    setTimeout(() => {
      if (asksAgain(askedAtPreference.get(), neverPreference.get(), Date.now())) {
        void begin(mainWindow(), false);
      }
    }, 4000);
  });
}

async function begin(window: BrowserWindow | null, byHand: boolean): Promise<void> {
  if (busy) {
    return;
  }
  busy = true;
  try {
    if (!movedPreference.get() && !(await move(window, byHand))) {
      return;
    }
    await offerRemoval(window);
  } catch (error) {
    console.error("[mac-move]", error);
    await tellFailure(window, error).catch(() => {});
  } finally {
    busy = false;
  }
}

/** The app in Applications under the new program's name, if it is the new program. */
async function newAppInstalled(): Promise<boolean> {
  try {
    const { stdout } = await run("/usr/bin/plutil", [
      "-extract",
      "CFBundleIdentifier",
      "raw",
      join(NEW_APP_PATH, "Contents/Info.plist"),
    ]);
    return isNewApp(stdout.trim());
  } catch {
    return false;
  }
}

async function readFeed(): Promise<NewApp> {
  const response = await net.fetch(NEW_APP_FEED, {
    cache: "no-store",
    signal: AbortSignal.timeout(FEED_TIMEOUT_MILLISECONDS),
  });
  if (!response.ok) {
    throw new Error(`the feed of the new program: HTTP ${response.status}`);
  }
  return readNewAppFeed(await response.text());
}

/** Asks, and does it. False when the person stays, or nothing can be offered now. */
async function move(window: BrowserWindow | null, byHand: boolean): Promise<boolean> {
  let feed: NewApp | null = null;
  if (!(await newAppInstalled())) {
    try {
      feed = await readFeed();
    } catch (error) {
      if (byHand) {
        throw error;
      }
      // No network yet: asked at another launch.
      console.error("[mac-move] feed", error);
      return false;
    }
  }
  const answer = await ask(window, {
    message: translate("A new VPN4TV for the Mac is out"),
    detail: translate(
      "It is lighter and made for the Mac. This program will install it and hand your keys over; the VPN turns off for that time. You can stay here as well.",
    ),
    buttons: [translate("Move"), translate("Not Now")],
    checkboxLabel: byHand ? undefined : translate("Don't offer again"),
  });
  askedAtPreference.set(Date.now());
  if (answer.response !== 0) {
    neverPreference.set(answer.checkboxChecked);
    return false;
  }
  const progress = openProgress();
  try {
    if (feed !== null) {
      await install(feed, progress);
    }
    progress.say(translate("Handing the keys over…"), "", null);
    await managedService?.stopService({}).catch(() => {});
    await openWithKeys();
  } catch (error) {
    if (progress.cancelled.aborted) {
      return false;
    }
    throw error;
  } finally {
    progress.close();
  }
  movedPreference.set(true);
  // Two programs that connect by themselves get in each other's way.
  setOpenAtLogin(false);
  setPreference("vpn4tv-auto-connect", false);
  return true;
}

async function install(feed: NewApp, progress: Progress): Promise<void> {
  const folder = await mkdtemp(join(app.getPath("temp"), "VPN4TV-move-"));
  try {
    const archive = join(folder, "VPN4TV.zip");
    await download(feed, archive, progress);
    progress.say(translate("Installing…"), "", null);
    const unpacked = join(folder, "new");
    await run("/usr/bin/ditto", ["-x", "-k", archive, unpacked]);
    const apps = (await readdir(unpacked)).filter((name) => name.endsWith(".app"));
    if (apps.length !== 1) {
      throw new Error("the archive does not hold one program");
    }
    const fresh = join(unpacked, apps[0]);
    await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", `-R${NEW_APP_REQUIREMENT}`, fresh]);
    progress.cancelled.throwIfAborted();
    // Fails over another program of that name, and without an administrator's rights.
    await rename(fresh, NEW_APP_PATH);
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}

async function download(feed: NewApp, path: string, progress: Progress): Promise<void> {
  const title = translate("Downloading the new VPN4TV…");
  const locale = preferredLocale();
  progress.say(title, megabytes(0, feed.size, locale), 0);
  const response = await net.fetch(feed.url, { cache: "no-store", signal: progress.cancelled });
  if (!response.ok || response.body === null) {
    throw new Error(`the new program: HTTP ${response.status}`);
  }
  const hash = createHash("sha256");
  const file = createWriteStream(path);
  const failed = new Promise<never>((_, reject) => file.once("error", reject));
  failed.catch(() => {});
  let received = 0;
  let told = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      hash.update(value);
      received += value.byteLength;
      if (!file.write(value)) {
        await Promise.race([new Promise((drained) => file.once("drain", drained)), failed]);
      }
      if (received - told >= 256 * 1024) {
        told = received;
        progress.say(title, megabytes(received, feed.size, locale), received / feed.size);
      }
    }
  } finally {
    await Promise.race([new Promise<void>((ended) => file.end(ended)), failed]);
  }
  if (received !== feed.size || hash.digest("hex") !== feed.sha256) {
    throw new Error("the download is damaged");
  }
}

/**
 * The new program, then each key by our own link, a little apart: it downloads
 * a key before it takes the next, and the last one is the one it selects.
 */
async function openWithKeys(): Promise<void> {
  await run("/usr/bin/open", ["-a", NEW_APP_PATH]);
  for (const link of movedKeys().links) {
    await wait(4000);
    await run("/usr/bin/open", ["-a", NEW_APP_PATH, link]);
  }
}

function movedKeys() {
  const { profiles, selectedId } = profilesState();
  return keysToMove(profiles, selectedId);
}

async function offerRemoval(window: BrowserWindow | null): Promise<void> {
  const { asText } = movedKeys();
  const details = [
    translate("Go through its first steps and connect. Once it works, this program can be removed: macOS asks for the password of the Mac."),
  ];
  if (asText.length > 0) {
    details.push(`${translate("Keys pasted as text do not go over, add them there again:")} ${asText.join(", ")}`);
  }
  const answer = await ask(window, {
    message: translate("The new VPN4TV is in Applications"),
    detail: details.join("\n\n"),
    buttons: [translate("Remove This Program"), translate("Keep Both")],
    checkboxLabel: translate("Don't ask again"),
  });
  askedAtPreference.set(Date.now());
  neverPreference.set(answer.checkboxChecked);
  // False: the question for the password was dismissed.
  if (answer.response !== 0 || !(await runElevatedServiceCommand(["service", "uninstall"]))) {
    return;
  }
  const bundle = resolve(app.getPath("exe"), "../../..");
  await shell.trashItem(bundle).catch(() => shell.showItemInFolder(bundle));
  handOver();
  app.quit();
}

async function tellFailure(window: BrowserWindow | null, error: unknown): Promise<void> {
  const answer = await ask(window, {
    message: translate("Couldn't install the new VPN4TV"),
    detail: error instanceof Error ? error.message : String(error),
    buttons: [translate("Open the Website"), translate("Close")],
  });
  if (answer.response === 0) {
    await shell.openExternal(SITE);
  }
}

interface Question {
  message: string;
  detail: string;
  /** The first does it, the second and Esc do not. */
  buttons: [string, string];
  checkboxLabel?: string;
}

function ask(window: BrowserWindow | null, question: Question): Promise<Electron.MessageBoxReturnValue> {
  const options: Electron.MessageBoxOptions = { ...question, type: "none", defaultId: 0, cancelId: 1, noLink: true };
  return window !== null && !window.isDestroyed() && window.isVisible()
    ? dialog.showMessageBox(window, options)
    : dialog.showMessageBox(options);
}

interface Progress {
  /** `value` from 0 to 1, null for a bar without an end. */
  say(text: string, note: string, value: number | null): void;
  /** The person closed the window: nothing is installed. */
  cancelled: AbortSignal;
  close(): void;
}

const PROGRESS_PAGE = `<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark">
<style>body{font:13px -apple-system;margin:0;padding:22px 24px;user-select:none;cursor:default}
progress{width:100%;margin:12px 0 6px;accent-color:#6a3de8}p{margin:0}#note{opacity:.6;min-height:1.3em;font-variant-numeric:tabular-nums}</style>
<p id="text"></p><progress id="bar" max="1"></progress><p id="note"></p>
<script>function say(text,note,value,dir){document.dir=dir;document.getElementById("text").textContent=text;document.getElementById("note").textContent=note;
const bar=document.getElementById("bar");if(value===null)bar.removeAttribute("value");else bar.value=value}</script>`;

function openProgress(): Progress {
  const controller = new AbortController();
  const window = new BrowserWindow({
    width: 420,
    height: 150,
    useContentSize: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    title: "VPN4TV",
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  window.once("closed", () => controller.abort());
  const loaded = window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PROGRESS_PAGE)}`).catch(() => {});
  const direction = ["ar", "fa"].includes(desktopLanguageFromLocale(preferredLocale())) ? "rtl" : "ltr";
  return {
    say: (text, note, value) => {
      void loaded
        .then(() =>
          window.isDestroyed()
            ? undefined
            : window.webContents.executeJavaScript(`say(${JSON.stringify(text)},${JSON.stringify(note)},${String(value)},"${direction}")`),
        )
        .catch(() => {});
    },
    cancelled: controller.signal,
    close: () => {
      if (!window.isDestroyed()) {
        window.removeAllListeners("closed");
        window.destroy();
      }
    },
  };
}
