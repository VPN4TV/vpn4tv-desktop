// VPN4TV: the onboarding session that lives in the main process.
//
// The user opens our Telegram bot (QR or button) and the bot pushes the
// subscription back through a long poll keyed by two ids — a UUID (in the QR /
// deep link) and a 10-digit code the user can type. On success we convert the
// subscription and create the profile, exactly like the mobile clients.

import { BrowserWindow, ipcMain, shell } from "electron";

import { VPN4TV_ONBOARDING_CALL, VPN4TV_ONBOARDING_EVENT } from "../../shared/ipc";
import { placesOfPoll } from "../keyServer";
import { convertCheckedKeys, createKeyProfile, createProfile, profilesState } from "../profiles";
import { identity } from "./index";
import { isKeyAddress, unfoldKeyPage } from "./keyPage";
import {
  type PollOutcome,
  deviceHeaders,
  formatPairingCode,
  greetedName,
  newPairingCode,
  telegramDeepLink,
  telegramQRLink,
} from "./onboarding";
import { PairingPoller } from "./pairingPoller";

/** Give up after this long so a forgotten window stops polling our backend. */
const SESSION_TIMEOUT_MILLISECONDS = 15 * 60 * 1000;
/** The server gives a key again for three minutes: one that cannot be taken is tried this often. */
const MOST_TRIES = 3;

export interface OnboardingSession {
  uuid: string;
  code: string;
  codeDisplay: string;
  qrLink: string;
  deepLink: string;
  /** Our proxy for Telegram, while the server names one (telegramProxy). */
  proxyUrl: string | null;
}

export type OnboardingEvent =
  | { type: "user"; name: string }
  | { type: "imported"; profileName: string }
  | { type: "error"; message: string }
  | { type: "proxy"; link: string | null }
  | { type: "offline" }
  // Our server has answered, for the first time or again: the key is waited for.
  | { type: "online" }
  // The poll gave up: the code on screen is dead and must be replaced.
  | { type: "expired" };

let session: OnboardingSession | null = null;
let asking: AbortController | null = null;

function broadcast(event: OnboardingEvent): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.webContents.send(VPN4TV_ONBOARDING_EVENT, event);
    }
  }
}

function start(version: string): OnboardingSession {
  const created: OnboardingSession = {
    uuid: crypto.randomUUID(),
    code: newPairingCode(),
    codeDisplay: "",
    qrLink: "",
    deepLink: "",
    proxyUrl: null,
  };
  created.codeDisplay = formatPairingCode(created.code);
  created.qrLink = telegramQRLink(created.uuid, version);
  created.deepLink = telegramDeepLink(created.uuid, version);
  session = created;
  asking = new AbortController();
  void listen(created, version, asking);
  return created;
}

function cancel(): void {
  asking?.abort();
  asking = null;
  session = null;
}

/** Asks until the key has come, the time is over or the window is closed. */
async function listen(active: OnboardingSession, version: string, end: AbortController): Promise<void> {
  const poller = new PairingPoller(placesOfPoll(deviceHeaders(identity(version))));
  let told: "online" | "offline" | null = null;
  poller.onLink = (link) => {
    const now = link === "noConnection" ? "offline" : link === "connected" ? "online" : told;
    if (now !== null && now !== told) {
      told = now;
      broadcast({ type: now });
    }
  };
  const failed = new Map<string, number>();
  // One answer at a time: the same key may come for both ids.
  let turn: Promise<boolean> = Promise.resolve(false);
  const take = (outcome: PollOutcome): Promise<boolean> => {
    turn = turn.then(async (done) => done || end.signal.aborted || (await takeOutcome(active, outcome, failed)));
    return turn;
  };
  const over = setTimeout(() => {
    void turn.then((done) => {
      if (!done && !end.signal.aborted) {
        broadcast({ type: "expired" });
        end.abort();
      }
    });
  }, SESSION_TIMEOUT_MILLISECONDS);
  // Both ids at once: whichever of the two the user gave to the bot.
  await Promise.race([poller.listen(active.uuid, take, end.signal), poller.listen(active.code, take, end.signal)]);
  clearTimeout(over);
  end.abort();
}

/** True: the key is there. */
async function takeOutcome(active: OnboardingSession, outcome: PollOutcome, failed: Map<string, number>): Promise<boolean> {
  if (outcome.kind === "networkError") {
    return false;
  }
  if (outcome.kind === "empty") {
    if (outcome.proxy !== undefined && outcome.proxy !== active.proxyUrl && session === active) {
      active.proxyUrl = outcome.proxy;
      broadcast({ type: "proxy", link: outcome.proxy });
    }
    return false;
  }
  const payload = outcome.payload;
  switch (payload.type) {
    case "user_info": {
      const name = greetedName(payload);
      if (name.length > 0) {
        broadcast({ type: "user", name });
      }
      return false;
    }
    case "vpn_config_processed": {
      const entries = Array.isArray(payload.config)
        ? payload.config.filter((entry): entry is string => typeof entry === "string")
        : [];
      const key = entries.join("\n");
      const tries = failed.get(key) ?? 0;
      if (tries >= MOST_TRIES) {
        return false;
      }
      try {
        const profileName = await importConfigs(entries);
        broadcast({ type: "imported", profileName });
        if (session === active) {
          session = null;
        }
        return true;
      } catch (error) {
        failed.set(key, tries + 1);
        broadcast({ type: "error", message: error instanceof Error ? error.message : String(error) });
        return false;
      }
    }
    default:
      return false;
  }
}

/**
 * The bot sends either subscription URLs or inline configs. A URL becomes a
 * remote profile so it keeps auto-updating; inline configs are converted and
 * stored as a local profile.
 */
async function importConfigs(entries: string[]): Promise<string> {
  if (entries.length === 0) {
    throw new Error("The bot sent an empty configuration.");
  }
  const keys = entries.flatMap((entry) => unfoldKeyPage(entry.trim()));
  const remoteUrl = keys.find(isKeyAddress);
  if (remoteUrl !== undefined) {
    const profile = await createKeyProfile(remoteUrl, (title) => uniqueName(title ?? "VPN4TV Premium"));
    return profile.name;
  }

  const content = await convertCheckedKeys(keys.join("\n"));
  const name = uniqueName("VPN4TV");
  await createProfile({ name, type: "local", content });
  return name;
}

function uniqueName(base: string): string {
  const existing = new Set(profilesState().profiles.map((profile) => profile.name));
  if (!existing.has(base)) {
    return base;
  }
  let index = 2;
  while (existing.has(`${base} (${index})`)) {
    index += 1;
  }
  return `${base} (${index})`;
}

export function registerOnboarding(version: string): void {
  ipcMain.handle(VPN4TV_ONBOARDING_CALL, async (_event, method: string, argument: unknown) => {
    switch (method) {
      case "start":
        return session ?? start(version);
      case "restart":
        cancel();
        return start(version);
      case "cancel":
        cancel();
        return null;
      case "openExternal": {
        if (typeof argument !== "string") {
          throw new Error("invalid link");
        }
        // tg:// and https:// only — never hand an arbitrary scheme to the OS.
        if (!argument.startsWith("tg://") && !argument.startsWith("https://")) {
          throw new Error("unsupported link");
        }
        await shell.openExternal(argument);
        return null;
      }
      default:
        throw new Error(`unknown onboarding method: ${method}`);
    }
  });
}
