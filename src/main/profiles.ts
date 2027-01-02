import { ConnectError } from "@connectrpc/connect";
import { BrowserWindow, app, clipboard, dialog, ipcMain } from "electron";
import { copyFile, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { type KeyAnswer, isKeyAddress, readKeyPage, throughPage, unfoldKeyPage } from "./vpn4tv/keyPage";
import { pickApplication, runningApplications } from "./vpn4tv/applications";
import { sendSupportReport, type SupportReportResult } from "./vpn4tv/supportReport";
import { decodeVpn4tvLink } from "./vpn4tv/parser";
import { applyBridgeAuth } from "./vpn4tv/bridgeAuth";
import {
  type ResolvedHostsStore,
  hasFakeDns,
  injectProbedDns,
  injectResolvedHosts,
  preResolveHosts,
  probeDns,
  serverHosts,
  stripFakeDns,
} from "./vpn4tv/dns";
import { timePastTunnel } from "./vpn4tv/deviceTime";
import { FakeAddresses } from "./vpn4tv/fakeAddresses";
import { NoProxiesError } from "./vpn4tv/generator";
import { applyIPv6Support } from "./vpn4tv/ipv6";
import { type KeptKey, readKeys, writeKeys } from "./vpn4tv/keyBackup";
import { KEY_FILE_EXTENSIONS, keyFileName, nameOfLink, readKeyFile } from "./vpn4tv/keyFile";
import { type KnownNetwork, networksNow } from "./vpn4tv/knownNetworks";
import { useLocalProxy } from "./vpn4tv/localProxy";
import {
  type OutlineKeyOutcome,
  type OutlineKeyVerdict,
  WAIT_WITHOUT_EARLIER_MS,
  deadOutlineTags,
  hasDynamicOutlineKeys,
  outlineKeyLine,
  outlineKeyVerdict,
  resolveDynamicOutlineKeys,
} from "./vpn4tv/outlineDynamic";
import { usableRuleSets } from "./vpn4tv/russiaDirect";
import { probeDnsRu, probeProxyAlive } from "./vpn4tv/russiaDirectProbe";
import {
  type Prepared,
  type Wanted,
  RussiaDirectRuntime,
  russiaDirectLabel,
  russiaDirectLine,
} from "./vpn4tv/russiaDirectRuntime";
import { type GenerationAnswer, GenerationWatch, parseGeneration } from "./vpn4tv/generation";
import { wholeFetch } from "./vpn4tv/httpAnswer";
import { anchorFetch, anchorOf, isOwnServer } from "./vpn4tv/infra";
import { KeyServerUnreachable, downloadKey } from "./vpn4tv/keyDownload";
import { decodeProfileTitle, parseUpdateInterval, resilientGet } from "./vpn4tv/onboarding";
import {
  applyPastTunnel,
  blamesPastTunnel,
  newPastTunnelWay,
  pastTunnelFetch,
} from "./vpn4tv/pastTunnel";
import { startSkippingRefused } from "./vpn4tv/outboundSkip";
import { type PlannedKey, RefreshPlan } from "./vpn4tv/refreshPlan";
import { refreshStep, serversRecord } from "./vpn4tv/serversOrder";
import { StartCancelled, StartWait } from "./vpn4tv/startWait";
import {
  EmptySubscriptionError,
  allThroughVpnEnabled,
  autoConnectEnabled,
  convertCheckedSubscription,
  hwid,
  forgetSubscriptionInfo,
  keysMadeByPreference,
  killSwitchEnabled,
  knownGeneration,
  proxyModeEnabled,
  rememberGeneration,
  rememberRuDirect,
  rememberSubscriptionInfo,
  ruDirectOff,
  ruVpnExtra,
  subscriptionHeaders,
  subscriptionServersMark,
  subscriptionInfo,
} from "./vpn4tv";
import { ServiceStatus_Type } from "../shared/gen/daemon/started_service_pb";
import { ProfileContent_Type } from "../shared/gen/experimental/boxdd/desktop_service_pb";
import { PROFILES_CALL, PROFILES_CHANGED } from "../shared/ipc";
import { desktopLanguageFromLocale, translateDesktop } from "../shared/translations";
import type {
  ProfileCreate,
  ProfileMetadata,
  ProfileMetadataPatch,
  ProfileType,
  ProfilesResult,
  ProfilesState,
} from "../shared/ipc";
import { writeApplicationCacheFile } from "./appCache";
import { clearServiceLogLines, writeKeyLine, writeServiceLogLine } from "./appLog";
import { desktopService, managedService, startedService } from "./daemon";
import { preferredLocale } from "./locale";
import {
  Preference,
  preferenceSnapshot,
  removePreference,
  setPreference,
  settingsDatabase,
} from "./database";
import { connectAsked } from "./networkRule";
import { closeNotice, currentNotice, noteServersLeftOut, openNoticeSettings } from "./notices";
import { logLines } from "./session";
import { oomStartOptions } from "./settings";
import { applicationService } from "./worker";
import { keepMirrors, mirrors, pastTunnelPreference, wayPastTunnel } from "./keyServer";
import { daemonState } from "./state";

const MINIMUM_UPDATE_INTERVAL_MINUTES = 15;
const DEFAULT_UPDATE_INTERVAL_MINUTES = 60;
const REMOTE_REQUEST_TIMEOUT_MILLISECONDS = 30_000;
const MAXIMUM_REMOTE_PROFILE_BYTES = 16 * 1024 * 1024;
const MAXIMUM_REMOTE_ERROR_BYTES = 64 * 1024;

interface ProfileRow {
  id: string;
  name: string;
  type: string;
  remote_url: string | null;
  auto_update: number;
  auto_update_interval_minutes: number;
  last_updated: number | null;
  item_order: number;
}

function profilesDirectory(): string {
  return join(app.getPath("userData"), "profiles");
}

function contentPath(id: string): string {
  return join(profilesDirectory(), `${id}.json`);
}

async function atomicWriteFile(path: string, content: string): Promise<void> {
  await mkdir(profilesDirectory(), { recursive: true });
  const temporaryPath = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, content);
    await rename(temporaryPath, path);
  } finally {
    await unlink(temporaryPath).catch(() => {});
  }
}

const profileOperations = new Map<string, Promise<void>>();

function runProfileOperation<Result>(
  id: string,
  operation: () => Promise<Result>,
): Promise<Result> {
  const previous = profileOperations.get(id) ?? Promise.resolve();
  const result = previous.catch(() => {}).then(operation);
  const settled = result.then(
    () => {},
    () => {},
  );
  profileOperations.set(id, settled);
  return result.finally(() => {
    if (profileOperations.get(id) === settled) {
      profileOperations.delete(id);
    }
  });
}

const selectedProfilePreference = new Preference<string | null>(
  "selected_profile_id",
  null,
  (value) => {
    if (typeof value !== "string" || value === "") {
      throw new Error("invalid selected profile preference");
    }
    return value;
  },
);

function profileFromRow(row: ProfileRow): ProfileMetadata {
  const profile: ProfileMetadata = {
    id: row.id,
    name: row.name,
    type: row.type as ProfileType,
    autoUpdate: row.auto_update !== 0,
    autoUpdateIntervalMinutes: row.auto_update_interval_minutes,
  };
  if (row.remote_url !== null) {
    profile.remoteUrl = row.remote_url;
  }
  if (row.last_updated !== null) {
    profile.lastUpdated = row.last_updated;
  }
  return profile;
}

function listProfiles(): ProfileMetadata[] {
  const rows = settingsDatabase()
    .prepare("SELECT * FROM profiles ORDER BY item_order ASC")
    .all() as unknown as ProfileRow[];
  return rows.map(profileFromRow);
}

function selectedProfileId(): string | null {
  return selectedProfilePreference.get();
}

function writeSelectedProfileId(id: string | null): void {
  selectedProfilePreference.set(id);
}

function findProfile(id: string): ProfileMetadata {
  const row = settingsDatabase()
    .prepare("SELECT * FROM profiles WHERE id = ?")
    .get(id) as ProfileRow | undefined;
  if (row === undefined) {
    throw new Error(`profile not found: ${id}`);
  }
  return profileFromRow(row);
}

// Mirrors the Apple client's ProfileManager.uniqueName: appends " (n)" until
// the name is free, so imported or created profiles never collide.
function uniqueName(baseName: string): string {
  const existing = new Set(listProfiles().map((profile) => profile.name));
  if (!existing.has(baseName)) {
    return baseName;
  }
  let counter = 1;
  while (existing.has(`${baseName} (${counter})`)) {
    counter += 1;
  }
  return `${baseName} (${counter})`;
}

const changeListeners: (() => void)[] = [];

export function onProfilesChanged(listener: () => void) {
  changeListeners.push(listener);
}

export function profilesState(): ProfilesState {
  return { selectedId: selectedProfileId(), profiles: listProfiles() };
}

function notifyChanged() {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.webContents.isDestroyed()) {
      window.webContents.send(PROFILES_CHANGED);
    }
  }
  for (const listener of changeListeners) {
    listener();
  }
}

async function checkConfig(content: string): Promise<void> {
  await applicationService.checkConfig({ content });
}

function errorMessage(error: unknown): string {
  if (error instanceof ConnectError) {
    return error.rawMessage;
  }
  return error instanceof Error ? error.message : String(error);
}

/** VPN4TV: an error in the words of the window. */
export function errorInWords(error: unknown): string {
  if (error instanceof EmptySubscriptionError || error instanceof NoProxiesError) {
    return translateDesktop(
      desktopLanguageFromLocale(preferredLocale()),
      "There is no server in this key that the program knows.",
    );
  }
  return errorMessage(error);
}

async function readLimitedResponse(
  response: Response,
  maximumBytes: number,
): Promise<string> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maximumBytes) {
    throw new Error(`response exceeds ${maximumBytes} bytes`);
  }
  if (response.body === null) {
    return "";
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let totalLength = 0;
  for (;;) {
    const result = await reader.read();
    if (result.done) {
      break;
    }
    totalLength += result.value.byteLength;
    if (totalLength > maximumBytes) {
      await reader.cancel();
      throw new Error(`response exceeds ${maximumBytes} bytes`);
    }
    chunks.push(Buffer.from(result.value));
  }
  return Buffer.concat(chunks, totalLength).toString("utf-8");
}

// VPN4TV: the servers the core refused when a key was last read, with its words
// (vpn4tv/outboundSkip.ts); the next start writes them to the service log.
const leftOutOfKey = new Map<string, ReadonlyMap<string, string>>();

async function fetchRemoteContent(remoteUrl: string, profileId?: string, adding = false): Promise<string> {
  return (await fetchRemoteProfile(remoteUrl, profileId, undefined, false, adding)).content;
}

/**
 * The key's download (vpn4tv/keyDownload.ts): the app's usual way, past the
 * tunnel while there is one, and for a link of ours the mirror, its address and
 * the mirrors of the signed list.
 */
async function fetchKey(
  requestUrl: URL,
  headers: Headers,
  pastTunnelFirst: boolean,
): Promise<Response> {
  const request = (timeoutMs: number) => ({
    headers: Object.fromEntries(headers.entries()),
    timeoutMs,
    maximumBytes: MAXIMUM_REMOTE_PROFILE_BYTES,
  });
  try {
    return await downloadKey(
      requestUrl.href,
      {
        usual: (url, timeoutMs) => wholeFetch(url, request(timeoutMs)),
        past: () => {
          const way = wayPastTunnel();
          return way === null ? null : (url, timeoutMs) => pastTunnelFetch(way, url, request(timeoutMs));
        },
        anchor: (url, timeoutMs, address) => anchorFetch(url, request(timeoutMs), address === undefined ? undefined : anchorOf(url, address)),
        mirrors,
      },
      { pastFirst: pastTunnelFirst, timeoutMs: REMOTE_REQUEST_TIMEOUT_MILLISECONDS, note: writeKeyLine },
    );
  } catch (error) {
    if (!(error instanceof KeyServerUnreachable)) {
      throw error;
    }
    // Shown as it is, under the pairing's code or in an error window.
    const text = translateDesktop(
      desktopLanguageFromLocale(preferredLocale()),
      "Couldn't download the key. Check the internet connection and try again.",
    );
    throw new Error(`${text} (${error.message})`, { cause: error });
  }
}

/** What the download of a key brought. */
interface FetchedKey {
  content: string;
  routingChanged: boolean;
  servers: string;
  /** The name and the refresh interval its server gives, if any. */
  title?: string;
  updateIntervalHours?: number;
}

// Mirrors libbox's HTTPClient (experimental/libbox/http.go): SetURL turns
// URL userinfo into a basic Authorization header, and Execute accepts only
// HTTP 200, reporting other statuses as "HTTP <Status>: <body>".
async function fetchSubscription(remoteUrl: string, pastTunnelFirst: boolean): Promise<KeyAnswer> {
  const requestUrl = new URL(remoteUrl);
  // VPN4TV: identify the install and the platform — the backend tailors the
  // returned subscription on x-device-os.
  const headers = new Headers(subscriptionHeaders(__APP_VERSION__));
  if (requestUrl.username !== "" || requestUrl.password !== "") {
    const credentials = `${decodeURIComponent(requestUrl.username)}:${decodeURIComponent(requestUrl.password)}`;
    headers.set(
      "Authorization",
      `Basic ${Buffer.from(credentials).toString("base64")}`,
    );
    requestUrl.username = "";
    requestUrl.password = "";
  }
  const response = await fetchKey(requestUrl, headers, pastTunnelFirst);
  if (response.status !== 200) {
    const status =
      response.statusText === ""
        ? String(response.status)
        : `${response.status} ${response.statusText}`;
    let body: string;
    try {
      body = await readLimitedResponse(response, MAXIMUM_REMOTE_ERROR_BYTES);
    } catch (error) {
      throw new Error(
        `HTTP ${status}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    throw new Error(`HTTP ${status}: ${body}`);
  }
  return { body: await readLimitedResponse(response, MAXIMUM_REMOTE_PROFILE_BYTES), headers: response.headers };
}

/** `adding`: the key has no servers yet, so of a key page the servers in its link will do (vpn4tv/keyPage.ts). */
async function fetchRemoteProfile(
  remoteUrl: string,
  profileId?: string,
  stored?: string,
  pastTunnelFirst = false,
  adding = false,
): Promise<FetchedKey> {
  const page = readKeyPage(remoteUrl);
  const { body: subscription, headers, name } =
    page === null
      ? await fetchSubscription(remoteUrl, pastTunnelFirst)
      : await throughPage(page, adding, (link) => fetchSubscription(link, pastTunnelFirst));
  // VPN4TV: subscriptions arrive as proxy URIs / Xray JSON / base64 / vpn://,
  // not as sing-box configs — convert before anything stores or starts them.
  // A response that already is a sing-box config passes through untouched.
  if (profileId !== undefined) {
    rememberSubscriptionInfo(profileId, headers);
    rememberGeneration(profileId, headers);
  }
  // Checked by the core, and without the server it refuses, if there is one:
  // it used to fail the whole key (vpn4tv/outboundSkip.ts).
  const leftOut = new Map<string, string>();
  const content = await convertCheckedSubscription(subscription, stored, checkConfig, errorMessage, (tag, reason) =>
    leftOut.set(tag, reason),
  );
  if (profileId !== undefined) {
    leftOutOfKey.set(profileId, leftOut);
  }
  // Which servers these are whatever their order: a refresh that only reorders
  // them does not restart a running service (vpn4tv/serversOrder.ts).
  // The servers the core refused count too: once a newer core takes one, that is a change.
  const servers =
    subscriptionServersMark(subscription) + (leftOut.size === 0 ? "" : ` left out: ${[...leftOut.keys()].join(", ")}`);
  // VPN4TV: what our server says about "Russia direct" for this subscription
  // (x-vpn4tv-ru-direct, x-vpn4tv-ru-vpn), from a successful response only.
  const routingChanged = profileId !== undefined && rememberRuDirect(profileId, headers);
  return {
    content,
    routingChanged,
    servers,
    title: decodeProfileTitle(headers.get("profile-title")) ?? name,
    updateIntervalHours: parseUpdateInterval(headers.get("profile-update-interval")),
  };
}

async function insertProfile(
  profile: ProfileMetadata,
  content: string,
): Promise<ProfileMetadata> {
  await atomicWriteFile(contentPath(profile.id), content);
  const store = settingsDatabase();
  store.transaction(() => {
    const nextOrder = (
      store
        .prepare(
          "SELECT COALESCE(MAX(item_order) + 1, 0) AS next_order FROM profiles",
        )
        .get() as {
        next_order: number;
      }
    ).next_order;
    store
      .prepare(
        `INSERT INTO profiles (id, name, type, remote_url, auto_update,
          auto_update_interval_minutes, last_updated, item_order)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        profile.id,
        profile.name,
        profile.type,
        profile.remoteUrl ?? null,
        profile.autoUpdate ? 1 : 0,
        profile.autoUpdateIntervalMinutes,
        profile.lastUpdated ?? null,
        nextOrder,
      );
    writeSelectedProfileId(profile.id);
  })();
  notifyChanged();
  reconfigureAutoUpdate();
  followChosenKey(profile.id);
  return profile;
}

/**
 * VPN4TV: a running tunnel goes over to the key just added, or to the one that
 * takes the place of a deleted one, as it does to a key chosen by hand. It used
 * to stay with the previous key until the next connect, while the window named
 * the new one. Nobody waits for it: a start that fails shows by itself.
 */
function followChosenKey(id: string): void {
  void reloadIfSelectedAndRunning(id).catch((error: unknown) => {
    console.warn(`vpn4tv: the tunnel did not go over to the chosen key: ${errorMessage(error)}`);
  });
}

async function importProfileData(
  fileName: string,
  data: Uint8Array,
): Promise<void> {
  if (fileName.toLowerCase().endsWith(".bpf")) {
    const content = await applicationService.decodeProfile({ data });
    await checkConfig(content.config);
    const remote = content.type === ProfileContent_Type.REMOTE;
    // Shared profile files carry LastUpdated in either seconds or milliseconds.
    let lastUpdated: number | undefined;
    if (remote && content.lastUpdated > 0n) {
      lastUpdated =
        content.lastUpdated > 100_000_000_000n
          ? Number(content.lastUpdated)
          : Number(content.lastUpdated) * 1000;
    }
    await insertProfile(
      {
        id: crypto.randomUUID(),
        name: uniqueName(content.name || basename(fileName, ".bpf")),
        type: remote ? "remote" : "local",
        remoteUrl: remote ? content.remotePath : undefined,
        autoUpdate: remote ? content.autoUpdate : false,
        autoUpdateIntervalMinutes:
          remote && content.autoUpdateInterval > 0
            ? content.autoUpdateInterval
            : DEFAULT_UPDATE_INTERVAL_MINUTES,
        lastUpdated,
      },
      content.config,
    );
    return;
  }
  throw new Error(`unsupported profile file: ${fileName}`);
}

async function encodeProfileData(id: string): Promise<Uint8Array> {
  const profile = findProfile(id);
  const remote = profile.type === "remote";
  const encoded = await applicationService.encodeProfile({
    type: remote ? ProfileContent_Type.REMOTE : ProfileContent_Type.LOCAL,
    name: profile.name,
    config: await readFile(contentPath(id), "utf-8"),
    remotePath: remote ? profile.remoteUrl : undefined,
    autoUpdate: remote ? profile.autoUpdate : false,
    autoUpdateInterval: remote ? profile.autoUpdateIntervalMinutes : 0,
    lastUpdated:
      remote && profile.lastUpdated !== undefined
        ? BigInt(profile.lastUpdated)
        : 0n,
  });
  return encoded.data;
}

// ---- VPN4TV: "Russia direct" around every start (vpn4tv/russiaDirect*.ts) ----

const russiaDirect = new RussiaDirectRuntime({
  store: {
    get: (name) => preferenceSnapshot([name])[name],
    set: (name, value) => setPreference(name, value),
    remove: (name) => removePreference(name),
  },
  appVersion: __APP_VERSION__,
  checkConfig: async (content) => {
    try {
      await checkConfig(content);
    } catch (error) {
      throw new Error(errorMessage(error));
    }
  },
  serviceRunning: () =>
    daemonState.connection.phase === "connected" &&
    daemonState.status === ServiceStatus_Type.STARTED,
  log: (warn, message) => (warn ? console.warn : console.info)(`vpn4tv: ${message}`),
  schedule: (milliseconds, callback) => {
    const timer = setTimeout(callback, milliseconds);
    timer.unref();
    return () => clearTimeout(timer);
  },
});

/** What the user and our server want for [profileId]. */
function russiaDirectWanted(profileId?: string): Wanted {
  let offReason: string | null = null;
  if (allThroughVpnEnabled()) {
    offReason = "user";
  } else if (profileId !== undefined && ruDirectOff(profileId)) {
    offReason = "head";
  }
  return {
    offReason,
    extraExceptions: profileId === undefined ? [] : ruVpnExtra(profileId),
    sets: usableRuleSets(),
  };
}

/**
 * One line for support after every start and reload: whether "Russia direct"
 * is in and why not. Into the Logs screen too (appLog.ts), after the start,
 * since a start clears that log.
 */
function logRussiaDirect(prepared: Prepared): void {
  const line = russiaDirectLine(prepared);
  (prepared.warn ? console.warn : console.info)(`vpn4tv: ${line}`);
  writeServiceLogLine({ warn: prepared.warn, message: line }, true);
}

// Starts and reloads go to the daemon one at a time: the crash guard, the
// retry without the block and the one-time restart below each assume that
// nothing else replaces the config while they run.
let serviceStartChain: Promise<void> = Promise.resolve();

function runServiceStart<Result>(operation: () => Promise<Result>): Promise<Result> {
  const result = serviceStartChain.then(operation);
  serviceStartChain = result.then(
    () => {},
    () => {},
  );
  return result;
}

/** This run of the app has started (or is starting) the service itself. */
let startedThisSession = false;
/**
 * Set by the FakeDNS self-check when the proxy works and the fakeip path does
 * not: the starts of this session go without FakeDNS. A connect clears it, as
 * on Android.
 */
let fakeDnsAutoDisabled = false;
const fakeAddresses = new FakeAddresses();

/** The last DoH answers for the server names, between starts and runs. */
const resolvedHostsStore: ResolvedHostsStore = {
  async load() {
    const parsed = JSON.parse(await readFile(join(app.getPath("userData"), "dns_prefetch.json"), "utf-8")) as unknown;
    const answers: Record<string, string[]> = {};
    if (typeof parsed === "object" && parsed !== null) {
      for (const [host, addresses] of Object.entries(parsed)) {
        if (Array.isArray(addresses) && addresses.every((address) => typeof address === "string")) {
          answers[host] = addresses;
        }
      }
    }
    return answers;
  },
  async save(answers) {
    await atomicWriteFile(join(app.getPath("userData"), "dns_prefetch.json"), JSON.stringify(answers));
  },
};
/** A start of ours is talking to the daemon right now. */
let serviceStartRunning = false;

/** Bumped by every start: a fetch of Outline keys after a start belongs to that start only. */
let outlineKeySession = 0;
/** After a start that left keys unfetched: fetch them again (through the tunnel, as everything is) this long after it. */
const OUTLINE_AGAIN_PAUSES_MS = [5_000, 15_000];

function writeOutlineKeyLines(outcomes: readonly OutlineKeyOutcome[], again: boolean, startsRun: boolean): void {
  outcomes.forEach((outcome, index) => {
    const line = outlineKeyLine(outcome, again);
    const warn = outcome.state !== "fetched";
    (warn ? console.warn : console.info)(`vpn4tv: ${line}`);
    writeServiceLogLine({ warn, message: line }, startsRun && index === 0);
  });
}

/** What the user reads when a start stops for want of a key, with the hosts and why they did not answer. */
function outlineKeyError(verdict: OutlineKeyVerdict, outcomes: readonly OutlineKeyOutcome[]): string {
  const language = desktopLanguageFromLocale(preferredLocale());
  const text = translateDesktop(
    language,
    verdict === "pick-another"
      ? "Couldn't get the Outline key of the chosen server: the site that gives it out can't be reached from your network or answered with an error. Connect again: the app will choose the server itself (auto) and try to get the key through it."
      : "Couldn't get the Outline key: the site that gives it out can't be reached from your network or answered with an error. Ask the key's provider for a regular key that starts with ss://.",
  );
  const details = outcomes
    .filter((outcome) => outcome.state === "none")
    .map((outcome) => `${outcome.host}: ${outcome.reason}`)
    .join("; ");
  return details === "" ? text : `${text}\n\n${details}`;
}

/** The server the "select" group has once the core is up, or null when its groups do not come within 3 s. */
async function chosenServerAfterStart(): Promise<string | null> {
  for (let waited = 0; waited <= 3_000; waited += 100) {
    const group = daemonState.groups.find((candidate) => candidate.tag === "select");
    if (group !== undefined) {
      return group.selected;
    }
    await sleep(100);
  }
  return null;
}

/**
 * The keys a start could not fetch, fetched again a few seconds after it. A
 * key host blocked on the user's network is reachable through the tunnel,
 * which carries this process's traffic like any other. A key that comes is
 * written to the profile and the service restarts with it.
 */
function fetchOutlineKeysAgain(
  session: number,
  profileId: string | undefined,
  content: string,
  outcomes: readonly OutlineKeyOutcome[],
): void {
  let left = new Set(outcomes.filter((outcome) => outcome.state !== "fetched").map((outcome) => outcome.port));
  if (left.size === 0 || profileId === undefined) {
    return;
  }
  const wanted = () => session === outlineKeySession && daemonState.status === ServiceStatus_Type.STARTED;
  void (async () => {
    for (const pause of OUTLINE_AGAIN_PAUSES_MS) {
      await sleep(pause);
      if (!wanted()) {
        return;
      }
      const resolution = await resolveDynamicOutlineKeys(content, {
        onlyPorts: left,
        waitWithEarlierMs: WAIT_WITHOUT_EARLIER_MS,
      });
      if (!wanted()) {
        return;
      }
      writeOutlineKeyLines(resolution.outcomes, true, false);
      left = new Set(
        resolution.outcomes.filter((outcome) => outcome.state !== "fetched").map((outcome) => outcome.port),
      );
      if (resolution.content !== content) {
        // The profile may have been updated meanwhile; that update reloads by itself.
        const onDisk = await readFile(contentPath(profileId), "utf-8").catch(() => null);
        if (selectedProfileId() !== profileId || onDisk !== content || !wanted()) {
          return;
        }
        await atomicWriteFile(contentPath(profileId), resolution.content);
        restartSelectedInBackground("outline keys fetched after the start: restarting with them", {}, wanted);
        return;
      }
      if (left.size === 0) {
        return;
      }
    }
  })().catch((error: unknown) => {
    console.warn(`vpn4tv: outline keys after the start: ${errorMessage(error)}`);
  });
}

interface StartRequest {
  /** A connect: what the last session learned about "Russia direct" starts over. */
  newSession?: boolean;
  /** Check the final config in the worker first, and do not start if it is refused. */
  checkFirst?: boolean;
  /** The Connect button of the window, whose caller shows the error a start ends with (the tray and a start at launch show none). */
  byUser?: boolean;
}

/** The daemon itself went away during a call, as opposed to refusing it or not being there. */
function daemonDiedDuringCall(error: unknown): boolean {
  const message = errorMessage(error);
  if (/ECONNREFUSED|ENOENT/u.test(message)) {
    return false;
  }
  return /ECONNRESET|EPIPE|premature close|socket hang up|stream (?:was )?(?:closed|destroyed|reset)|GOAWAY/iu.test(
    message,
  );
}

async function startServiceWithContent(content: string, profileId?: string): Promise<void> {
  // Set before anything is awaited: the daemon's first STARTED of this run
  // must already see it (the one-time restart below).
  startedThisSession = true;
  await runServiceStart(() => startServiceNow(content, profileId, {}));
}

/** The start itself; only ever called inside runServiceStart. */
async function startServiceNow(
  content: string,
  profileId: string | undefined,
  request: StartRequest,
): Promise<void> {
  if (desktopService === null) {
    throw new Error("daemon is not available");
  }
  const begunAt = Date.now();
  startedThisSession = true;
  serviceStartRunning = true;
  // Whatever runs after this start is this start's config.
  russiaDirect.repairPending = false;
  // VPN4TV: a stop asked for meanwhile does not wait for the network (startWait.ts).
  const wait = new StartWait(daemonState, "stop-requested");
  try {
    // VPN4TV: Outline dynamic keys are meant to be fetched by the client before
    // connecting — the provider rotates servers behind them. The resolved key is
    // written back, so the next start still works when the key host is blocked.
    const outlineSession = ++outlineKeySession;
    let outlineOutcomes: OutlineKeyOutcome[] = [];
    if (hasDynamicOutlineKeys(content)) {
      const resolution = await wait.for(resolveDynamicOutlineKeys(content));
      outlineOutcomes = resolution.outcomes;
      if (resolution.content !== content) {
        content = resolution.content;
        if (profileId !== undefined) {
          await atomicWriteFile(contentPath(profileId), resolution.content).catch(() => {});
        }
      }
    }
    // A server whose key never came has no bridge: every connection through it
    // is refused. With no other server the start stops here with the reason
    // instead of "Connected" with nothing working (support case 2026-11-24).
    const deadOutline = deadOutlineTags(content, outlineOutcomes);
    if (outlineKeyVerdict(content, deadOutline, null) === "no-other-server") {
      writeOutlineKeyLines(outlineOutcomes, false, true);
      throw new Error(outlineKeyError("no-other-server", outlineOutcomes));
    }
    // VPN4TV: pick a resolver that is actually reachable on this network before
    // handing the config over — Russian ISPs kill DoH providers in waves, and the
    // one baked into the profile may be dead. Best effort: the probe never blocks
    // a connect for more than a few seconds and leaves the config alone on failure.
    // A machine with IPv6 switched off cannot take the tunnel's IPv6 address, and
    // the start aborts with "set ipv6 address: Element not found".
    // The config without "Russia direct": what a start that fails with it is
    // retried with, and what 1.0.0-beta.13 ran.
    // VPN4TV: and resolve the servers written by name through the DoH chain,
    // pinning the answers (sing-box has no failover between DNS servers). The
    // probe and the names run side by side, each bounded.
    if (request.newSession === true) {
      fakeDnsAutoDisabled = false;
    }
    const [probed, pinned] = await wait.for(
      Promise.all([probeDns(), preResolveHosts(serverHosts(content), resolvedHostsStore)]),
    );
    let transformed = injectResolvedHosts(injectProbedDns(content, probed), pinned);
    if (fakeDnsAutoDisabled) {
      transformed = stripFakeDns(transformed);
    }
    // VPN4TV: a local proxy in the place of the tunnel, for those who want it so.
    const proxyMode = proxyModeEnabled();
    if (proxyMode) {
      transformed = useLocalProxy(transformed);
    }
    // VPN4TV: the computer sets its clock past the tunnel (deviceTime.ts), and
    // the bridges' SOCKS5 inbounds want a password (bridgeAuth.ts).
    const base = applyBridgeAuth(applyIPv6Support(timePastTunnel(transformed)));
    if (request.newSession === true) {
      russiaDirect.newSession();
    }
    const wanted = russiaDirectWanted(profileId);
    const prepared = await russiaDirect.prepare(base, wanted);
    if (request.checkFirst === true) {
      await checkConfig(prepared.content);
    }
    const options = { ...(await oomStartOptions()), killSwitch: killSwitchEnabled() && !proxyMode };
    // VPN4TV: and a way past the tunnel for the app's own requests to the key
    // servers (pastTunnel.ts), in what the daemon is handed and nowhere else.
    // A start that fails on it is tried again without it.
    const service = desktopService;
    const way = proxyMode ? null : await newPastTunnelWay().catch(() => null);
    let wayApplied = false;
    pastTunnelPreference.set(null);
    // VPN4TV: one server the core cannot set up used to end the whole start
    // (outboundSkip.ts): the start goes on without it, and the Logs screen and
    // a report to support name it, with those left out when the key was read.
    const refused = new Map(profileId === undefined ? undefined : leftOutOfKey.get(profileId));
    const startedAt = Date.now();
    const startWithoutRefused = (configContent: string): Promise<void> =>
      startSkippingRefused(
        configContent,
        (content) => service.startService({ configContent: content, options }).then(() => undefined),
        errorMessage,
        (tag, reason) => {
          console.warn(`vpn4tv: the core refused server '${tag}', starting without it: ${reason}`);
          refused.set(tag, reason);
        },
        () => daemonState.stopRequestedAt < startedAt,
      );
    const handOver = async (given: string): Promise<void> => {
      // VPN4TV: the addresses FakeDNS gave out before stay known (fakeAddresses.ts).
      const configContent = fakeAddresses.forStart(given);
      const withWay = way === null ? null : applyPastTunnel(configContent, way);
      wayApplied = false;
      if (withWay !== null && withWay.applied) {
        try {
          await startWithoutRefused(withWay.content);
          wayApplied = true;
          return;
        } catch (error) {
          if (!blamesPastTunnel(errorMessage(error))) {
            throw error;
          }
          console.warn(
            `vpn4tv: start with the way past the tunnel failed, starting without it: ${errorMessage(error)}`,
          );
        }
      }
      await startWithoutRefused(configContent);
    };
    // VPN4TV: stopped by the user while the keys and the names were looked up
    // (seconds, and a reload in the background leaves the Disconnect button
    // where it is): a start handed over now would bring the VPN back.
    if (daemonState.stopRequestedAt >= begunAt) {
      console.info("vpn4tv: disconnected during the preparation of a start: not started");
      return;
    }
    const daemonWasUp = daemonState.connection.phase === "connected";
    russiaDirect.armForStart(prepared);
    let ran = prepared;
    try {
      await handOver(prepared.content);
    } catch (error) {
      if (daemonWasUp && daemonDiedDuringCall(error)) {
        // The core died taking the config. The system restarts the daemon,
        // and the crash guard leaves the block out of the next start.
        russiaDirect.onDaemonLost();
        throw error;
      }
      // A start that fails with "Russia direct" is retried without it; if that
      // fails too, the block was not the cause and the error is the one the
      // user saw before. Without it means with the torrent rule alone. Not
      // when the user asked to stop in the meantime.
      const fallback = russiaDirect.torrentsOnly(base, "session");
      if (
        prepared.content === base ||
        prepared.content === fallback ||
        daemonState.stopRequestedAt >= startedAt
      ) {
        russiaDirect.onStopped();
        throw error;
      }
      const message = errorMessage(error);
      console.warn(`vpn4tv: start with Russia direct failed, retrying without it: ${message}`);
      try {
        await handOver(fallback);
      } catch (retryError) {
        console.error(`vpn4tv: start without Russia direct failed too: ${errorMessage(retryError)}`);
        russiaDirect.onStopped();
        throw retryError;
      }
      russiaDirect.rolledBack(message);
      ran = {
        content: fallback,
        state: `off (session: the start with it failed: ${message})`,
        warn: true,
        guarded: false,
        usesDnsRu: false,
      };
    }
    pastTunnelPreference.set(wayApplied ? way : null);
    console.info(`vpn4tv: way past the tunnel for the key servers: ${wayApplied ? "on" : "none"}`);
    logRussiaDirect(ran);
    writeOutlineKeyLines(outlineOutcomes, false, false);
    for (const [tag, reason] of refused) {
      writeServiceLogLine({ warn: true, message: `server left out, the core refused it: ${tag}: ${reason}` });
    }
    noteServersLeftOut([...refused.keys()]);
    russiaDirect.recordApplied(russiaDirectLabel(wanted.offReason), ran);
    russiaDirect.onRunning(ran);
    // The checks ask the way any program does: there is a tunnel for that, or there is nothing to check.
    if (!proxyMode && russiaDirect.claimDnsCheck(ran)) {
      void runDnsRuSelfCheck();
    }
    if (!fakeDnsAutoDisabled && hasFakeDns(ran.content)) {
      void runFakeDnsSelfCheck();
    }
    // The server chosen by hand is one without a key while others work: it
    // goes back to auto (the core keeps the choice in its cache file). A
    // connect from the window stops with the reason, as on Android, where the
    // saved server is cleared and the next start goes through Auto; a start
    // nobody would see the error of (the tray, at launch, a reload) goes on
    // through auto.
    if (deadOutline.size > 0) {
      const chosen = await chosenServerAfterStart();
      if (outlineKeyVerdict(content, deadOutline, chosen) === "pick-another") {
        const stop = request.byUser === true;
        const line = `the chosen server has no Outline key: back to auto${stop ? ", stopping" : ""}`;
        console.warn(`vpn4tv: ${line}`);
        writeServiceLogLine({ warn: true, message: line });
        await startedService?.selectOutbound({ groupTag: "select", outboundTag: "auto" }).catch(() => {});
        if (stop) {
          daemonState.noteStopRequested();
          await managedService?.stopService({}).catch(() => {});
          throw new Error(outlineKeyError("pick-another", outlineOutcomes));
        }
        await startedService?.closeAllConnections({}).catch(() => {});
      }
    }
    fetchOutlineKeysAgain(outlineSession, profileId, content, outlineOutcomes);
  } catch (error) {
    if (!(error instanceof StartCancelled)) {
      throw error;
    }
    console.info("vpn4tv: disconnected during the preparation of a start: not started");
  } finally {
    wait.end();
    serviceStartRunning = false;
  }
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Russian names resolve at Yandex over TCP 53, outside the tunnel. Where that
 * port is closed (hotels, offices, networks abroad) Russian names would stop
 * resolving. Ask for one through the tunnel after connect; if dns-ru does not
 * answer while the proxy does, our DNS rule resolves through dns-direct for
 * the session, and reload. Only ever falls back, once per session.
 */
async function runDnsRuSelfCheck(): Promise<void> {
  try {
    await sleep(4_000); // let the tunnel and the bridges settle
    const wanted = () =>
      !russiaDirect.dnsRuFallback && daemonState.status === ServiceStatus_Type.STARTED;
    const warn = (message: string) => console.warn(`vpn4tv: ${message}`);
    // A second round a minute later when the first cannot tell: the proxy was
    // not up yet either (slow bridges, a start at boot).
    for (let round = 1; round <= 2; round++) {
      if (!wanted()) {
        return;
      }
      if (await probeDnsRu(3, wanted, warn)) {
        console.info("vpn4tv: dns-ru health check OK");
        return;
      }
      if (!wanted()) {
        return;
      }
      if (await probeProxyAlive(wanted)) {
        break;
      }
      warn(`dns-ru health check: no answer, but the proxy is down too — not blaming dns-ru (round ${round} of 2)`);
      if (round === 2) {
        return;
      }
      await sleep(60_000);
    }
    if (!wanted()) {
      return;
    }
    warn("dns-ru health check FAILED — Russian names resolve through dns-direct this session; reloading");
    writeServiceLogLine({ warn: true, message: "russia-direct: dns-ru does not answer, Russian names resolve through dns-direct this session" });
    russiaDirect.dnsRuFallback = true;
    await reloadSelectedIfRunning();
  } catch (error) {
    console.warn(`vpn4tv: dns-ru health check error: ${errorMessage(error)}`);
  }
}

/**
 * A name through the tunnel the way an application reaches it: the system
 * resolver's query is hijacked by the core and answered from FakeDNS, the
 * connection to the fake address is sniffed and sent through the proxy. Any
 * HTTP answer means the fakeip path works. As Android's
 * probeReachableThroughTunnel.
 */
async function probeThroughTunnel(attempts: number, wanted: () => boolean): Promise<boolean> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (!wanted()) {
      return false;
    }
    try {
      const response = await fetch("https://www.youtube.com/generate_204", {
        redirect: "manual",
        headers: { "User-Agent": "VPN4TV-healthcheck" },
        signal: AbortSignal.timeout(5_000),
      });
      if (response.status >= 200 && response.status < 400) {
        return true;
      }
      console.warn(`vpn4tv: tunnel probe attempt ${attempt}/${attempts}: HTTP ${response.status}`);
    } catch (error) {
      console.warn(`vpn4tv: tunnel probe attempt ${attempt}/${attempts} failed: ${errorMessage(error)}`);
    }
    if (attempt < attempts) {
      await sleep(3_000);
    }
  }
  return false;
}

/**
 * Where the fakeip path is broken on a network, every name an application asks
 * for leads nowhere. Reach a name through the tunnel after connect; if that
 * fails while the proxy answers by address, the rest of the session goes
 * without FakeDNS, and reload. Once per session, as on Android
 * (runFakeDnsHealthCheck).
 */
async function runFakeDnsSelfCheck(): Promise<void> {
  try {
    await sleep(3_000); // let the tunnel and the bridges settle
    const wanted = () => !fakeDnsAutoDisabled && daemonState.status === ServiceStatus_Type.STARTED;
    if (!wanted()) {
      return;
    }
    if (await probeThroughTunnel(3, wanted)) {
      console.info("vpn4tv: FakeDNS health check OK — reachable through tunnel");
      return;
    }
    if (!wanted()) {
      return;
    }
    // The name failed: the fakeip path, or the proxy itself? Only the first is
    // a reason to drop FakeDNS.
    if (!(await probeProxyAlive(wanted))) {
      console.warn("vpn4tv: FakeDNS health check: name unreachable but proxy also down — not attributing to FakeDNS");
      return;
    }
    if (!wanted()) {
      return;
    }
    console.warn("vpn4tv: FakeDNS health check FAILED — proxy alive but fakeip path broken; FakeDNS off this session, reloading");
    writeServiceLogLine({ warn: true, message: "FakeDNS does not work on this network: off until the next connect" });
    fakeDnsAutoDisabled = true;
    await reloadSelectedIfRunning();
  } catch (error) {
    console.warn(`vpn4tv: FakeDNS health check error: ${errorMessage(error)}`);
  }
}

let queuedSettingsReload: Promise<void> | null = null;

/**
 * Reload the running service after a setting the start-time config depends
 * on changed ("Everything through VPN", the dns-ru fallback). A burst of
 * changes merges into one reload: the queued one reads the settings when it
 * runs.
 */
export function reloadSelectedIfRunning(): Promise<void> {
  if (queuedSettingsReload !== null) {
    return queuedSettingsReload;
  }
  const reload = runServiceStart(async () => {
    queuedSettingsReload = null;
    const id = selectedProfileId();
    if (id === null || daemonState.status !== ServiceStatus_Type.STARTED) {
      return;
    }
    await startServiceNow(await readFile(contentPath(id), "utf-8"), id, {});
  });
  queuedSettingsReload = reload;
  return reload;
}

/** A restart of the selected profile that nobody asked for; skipped when the service is not running. */
function restartSelectedInBackground(why: string, request: StartRequest, stillWanted: () => boolean): void {
  void runServiceStart(async () => {
    if (!stillWanted() || daemonState.status !== ServiceStatus_Type.STARTED) {
      return;
    }
    const id = selectedProfileId();
    if (id === null) {
      return;
    }
    console.info(`vpn4tv: ${why}`);
    await startServiceNow(await readFile(contentPath(id), "utf-8"), id, request);
  }).catch((error: unknown) => {
    console.warn(`vpn4tv: ${why} — not done: ${errorMessage(error)}`);
  });
}

let firstStartedSeen = false;

/**
 * The daemon says STARTED. A start of ours handles "Russia direct" itself; a
 * service the daemon brought back on its own (after a crash or a reboot, or
 * running since before this app was started) gets three looks:
 *  - a crash with the block was recorded: restart it, the start leaves the
 *    block out (the daemon brought back the very config that crashed);
 *  - it came back less than 30 s ago with a config that carried the block:
 *    the crash guard covers the rest of those 30 s;
 *  - the first time in this run, when the app did not start the service
 *    itself and does not connect at launch: if the last start applied another
 *    revision of the block or lists (an update), restart it once — the daemon
 *    runs the config of the version before. The final config is checked in
 *    the worker first: a working tunnel is not dropped for a config the core
 *    would refuse.
 */
function onServiceStarted(): void {
  if (russiaDirect.repairPending) {
    restartSelectedInBackground(
      "restarting the service the daemon brought back after a crash with Russia direct",
      { newSession: true },
      () => russiaDirect.repairPending,
    );
    return;
  }
  if (serviceStartRunning) {
    return;
  }
  if (startedService !== null) {
    void startedService
      .getStartedAt({})
      .then((reply) => {
        if (!serviceStartRunning && reply.startedAt > 0n) {
          russiaDirect.onRestored(Date.now() - Number(reply.startedAt));
        }
      })
      .catch(() => {});
  }
  if (firstStartedSeen) {
    return;
  }
  firstStartedSeen = true;
  if (startedThisSession || autoConnectEnabled()) {
    return;
  }
  const id = selectedProfileId();
  if (id === null) {
    return;
  }
  const expected = russiaDirectLabel(russiaDirectWanted(id).offReason);
  if (russiaDirect.appliedLabel() === expected) {
    return;
  }
  restartSelectedInBackground(
    `one-time restart: the service runs a config without the current Russia direct (${russiaDirect.appliedLabel() ?? "none"} → ${expected})`,
    { newSession: true, checkFirst: true },
    () => !startedThisSession,
  );
}

/** Follow the daemon for the crash guard, the restart after a crash and the one-time restart. */
function watchServiceForRussiaDirect(): void {
  let lastStatus = daemonState.status;
  daemonState.on("change", () => {
    const status = daemonState.status;
    const previous = lastStatus;
    if (status === previous) {
      return;
    }
    lastStatus = status;
    if (status === null) {
      if (previous !== null) {
        clearServiceLogLines();
        // The status stream broke while connected: the daemon went down. (Another
        // user taking the service over also clears the status, but changes the
        // connection phase first; that is no crash.)
        if (daemonState.connection.phase === "connected") {
          russiaDirect.onDaemonLost();
        }
      }
      return;
    }
    if (status === ServiceStatus_Type.FATAL && serviceStartRunning) {
      // One try of a start under way failed: the next may follow at once, and
      // the start itself takes the crash guard off when none is left.
      return;
    }
    if (status === ServiceStatus_Type.IDLE || status === ServiceStatus_Type.FATAL) {
      if (previous !== null) {
        russiaDirect.onStopped();
      }
      return;
    }
    if (status === ServiceStatus_Type.STARTED) {
      onServiceStarted();
    }
  });
  daemonState.on("stop-requested", () => russiaDirect.onStopped());
}

/** Next to a stored profile: which profile the last refresh stored and which servers those were. */
function serversRecordPath(id: string): string {
  return `${contentPath(id)}.servers`;
}

async function readIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    return null;
  }
}

/** The profile's service is up or on its way up: it runs, or is about to be given, the stored profile. */
function runsOrStarts(id: string): boolean {
  if (selectedProfileId() !== id) {
    return false;
  }
  return (
    serviceStartRunning ||
    daemonState.status === ServiceStatus_Type.STARTING ||
    daemonState.status === ServiceStatus_Type.STARTED
  );
}

async function reloadIfSelectedAndRunning(id: string): Promise<void> {
  if (selectedProfileId() !== id) {
    return;
  }
  // A connect while this refresh ran may have read the old file: let it
  // finish, then reload it as well (as on Android).
  if (serviceStartRunning) {
    await serviceStartChain;
  }
  if (daemonState.status !== ServiceStatus_Type.STARTED) {
    return;
  }
  await startServiceWithContent(await readFile(contentPath(id), "utf-8"), id);
}

function intervalOrDefault(profile: ProfileMetadata): number {
  if (profile.autoUpdateIntervalMinutes > 0) {
    return Math.max(
      profile.autoUpdateIntervalMinutes,
      MINIMUM_UPDATE_INTERVAL_MINUTES,
    );
  }
  return DEFAULT_UPDATE_INTERVAL_MINUTES;
}

/** [byItself]: the key's own hourly refresh, with a pause after a failed try (vpn4tv/refreshPlan.ts). */
function updateRemoteProfile(id: string, pastTunnelFirst = false, byItself = false): Promise<void> {
  return runProfileOperation(id, async () => {
    const profile = findProfile(id);
    if (byItself && !refreshPlan.isDue(planned(profile), Date.now())) {
      // Another download of this key came or failed while this one waited for its turn.
      return;
    }
    try {
      await refreshRemoteProfile(profile, pastTunnelFirst);
    } catch (error) {
      if (byItself) {
        refreshPlan.failed(id, Date.now());
      }
      throw error;
    }
    refreshPlan.came(id);
  });
}

async function refreshRemoteProfile(profile: ProfileMetadata, pastTunnelFirst: boolean): Promise<void> {
  if (profile.type !== "remote" || !profile.remoteUrl) {
    throw new Error("not a remote profile");
  }
  const stored = await readIfExists(contentPath(profile.id));
  const { content: remoteContent, routingChanged, servers } = await fetchRemoteProfile(
    profile.remoteUrl,
    profile.id,
    stored ?? undefined,
    pastTunnelFirst,
  );
  await checkConfig(remoteContent);
  const record = await readIfExists(serversRecordPath(profile.id));
  const step = refreshStep({
    stored,
    generated: remoteContent,
    record,
    servers,
    running: runsOrStarts(profile.id),
  });
  if (step === "write") {
    await atomicWriteFile(contentPath(profile.id), remoteContent);
    await atomicWriteFile(serversRecordPath(profile.id), serversRecord(remoteContent, servers));
    await reloadIfSelectedAndRunning(profile.id);
  } else {
    if (step === "keep-order") {
      console.info("vpn4tv: key refresh: the same servers in another order, the running service keeps its own");
    } else if (record !== serversRecord(remoteContent, servers)) {
      // A profile from before this record existed, or stored by something
      // else: the next refresh knows it.
      await atomicWriteFile(serversRecordPath(profile.id), serversRecord(remoteContent, servers));
    }
    if (routingChanged) {
      // VPN4TV: only what our server says about "Russia direct" changed.
      await reloadIfSelectedAndRunning(profile.id);
    }
  }
  settingsDatabase()
    .prepare("UPDATE profiles SET last_updated = ? WHERE id = ?")
    .run(Date.now(), profile.id);
  notifyChanged();
}

export async function selectProfile(id: string): Promise<void> {
  findProfile(id);
  if (selectedProfileId() === id) {
    return;
  }
  writeSelectedProfileId(id);
  notifyChanged();
  await reloadIfSelectedAndRunning(id);
}

/**
 * VPN4TV: regenerate every remote profile — used when a setting that the
 * generator depends on (FakeDNS) changes, since the stored config is the
 * generated one. Local profiles keep whatever the user provided.
 */
export async function regenerateRemoteProfiles(): Promise<void> {
  await makePastedKeysAnew();
  for (const profile of profilesState().profiles) {
    if (profile.type !== "remote" || profile.remoteUrl === undefined) {
      continue;
    }
    try {
      const content = await fetchRemoteContent(profile.remoteUrl, profile.id);
      await atomicWriteFile(contentPath(profile.id), content);
      await reloadIfSelectedAndRunning(profile.id);
    } catch {
      // A refresh failure must not lose the profile the user already has.
    }
  }
}

/** What a pasted key was, beside the configuration made of it. */
function pastedTextPath(id: string): string {
  return `${contentPath(id)}.text`;
}

/**
 * VPN4TV: the pasted keys made anew from what was pasted, after a setting the
 * generator depends on has changed or another version of the app has come: a
 * key with a link refreshes itself, one without stayed for ever as the version
 * that took it had made it. Those from before the text was kept stay as they are.
 */
async function makePastedKeysAnew(): Promise<void> {
  for (const profile of listProfiles()) {
    if (profile.type !== "local") {
      continue;
    }
    try {
      const text = await readIfExists(pastedTextPath(profile.id));
      if (text === null) {
        continue;
      }
      const made = await convertCheckedKeys(text, profile.id);
      if (made !== (await readIfExists(contentPath(profile.id)))) {
        await atomicWriteFile(contentPath(profile.id), made);
        await reloadIfSelectedAndRunning(profile.id);
      }
    } catch (error) {
      // The key stays as it was.
      console.warn(`vpn4tv: a pasted key was not made anew: ${errorMessage(error)}`);
    }
  }
}

/** Once after each change of the app's version. */
export async function upgradeSavedKeys(): Promise<void> {
  if (keysMadeByPreference.get() === __APP_VERSION__) {
    return;
  }
  // The core checks each of them, and it is there a moment after the app.
  for (let waited = 0; daemonState.connection.phase !== "connected" && waited < 60; waited++) {
    await sleep(1_000);
  }
  await makePastedKeysAnew();
  keysMadeByPreference.set(__APP_VERSION__);
}

/** VPN4TV: a key by its text, a link, a file of ours with several of them; how many came. */
async function takeKeys(keys: readonly KeptKey[]): Promise<number> {
  const here = new Set<string>();
  for (const profile of listProfiles()) {
    const known = profile.remoteUrl ?? (await readIfExists(pastedTextPath(profile.id)));
    if (known !== null) {
      here.add(known);
    }
  }
  let chosen = selectedProfileId();
  let added = 0;
  let failure: unknown = null;
  for (const { name, key } of keys) {
    if (here.has(key)) {
      continue;
    }
    here.add(key);
    try {
      const id = await importPastedContent(name === "" ? "VPN4TV" : name, key);
      // A computer without keys takes the first of the file: the others only stand beside it.
      chosen ??= id;
      added++;
    } catch (error) {
      failure = error;
    }
  }
  if (added === 0 && failure !== null) {
    throw failure as Error;
  }
  if (chosen !== null && added > 0) {
    await selectProfile(chosen);
  }
  return added;
}

/** VPN4TV: a file opened with the app or named to it. */
export async function importKeyFile(path: string): Promise<void> {
  const { name, text } = await readKeyFile(path);
  await importPastedContent(name, text);
}

export async function startSelectedProfile(byUser = false): Promise<void> {
  // VPN4TV: before anything is awaited — see startServiceWithContent.
  startedThisSession = true;
  const selectedId = selectedProfileId();
  if (selectedId === null) {
    throw new Error("no profile selected");
  }
  const content = await readFile(contentPath(selectedId), "utf-8");
  // A connect: what the last session learned about "Russia direct" starts over.
  await runServiceStart(() => startServiceNow(content, selectedId, { newSession: true, byUser }));
}

let updateTimer: NodeJS.Timeout | null = null;
// VPN4TV: when each key refreshes itself, the pause after a failed try included.
const refreshPlan = new RefreshPlan();

function planned(profile: ProfileMetadata): PlannedKey {
  return { id: profile.id, lastUpdated: profile.lastUpdated, intervalMinutes: intervalOrDefault(profile) };
}

function selfRefreshingProfiles(): ProfileMetadata[] {
  return listProfiles().filter((profile) => profile.type === "remote" && profile.autoUpdate);
}

async function runDueProfileUpdates(): Promise<void> {
  const now = Date.now();
  await Promise.all(
    selfRefreshingProfiles()
      .filter((profile) => refreshPlan.isDue(planned(profile), now))
      .map(async (profile) => {
        try {
          await updateRemoteProfile(profile.id, false, true);
        } catch (error) {
          console.error(`update profile ${profile.name}:`, error);
        }
      }),
  );
}

function reconfigureAutoUpdate(): void {
  if (updateTimer !== null) {
    clearTimeout(updateTimer);
    updateTimer = null;
  }
  const wait = refreshPlan.wait(selfRefreshingProfiles().map(planned), Date.now());
  if (wait === null) {
    return;
  }
  updateTimer = setTimeout(() => {
    void runDueProfileUpdates().finally(() => {
      reconfigureAutoUpdate();
    });
  }, wait);
}

const handlers: Record<
  string,
  (...callArguments: never[]) => Promise<unknown>
> = {
  async list(): Promise<ProfilesState> {
    return profilesState();
  },

  // VPN4TV: the per-install id support asks users for.
  async vpn4tvDeviceId(): Promise<string> {
    return hwid();
  },

  // VPN4TV: expiry / traffic captured from the subscription headers.
  async vpn4tvSubscriptionInfo(id: string): Promise<unknown> {
    return subscriptionInfo(id);
  },

  async vpn4tvNotice(): Promise<unknown> {
    return currentNotice();
  },

  async vpn4tvCloseNotice(id: string): Promise<void> {
    closeNotice(id);
  },

  async vpn4tvNoticeSettings(kind: "clock" | "other-vpn"): Promise<void> {
    await openNoticeSettings(kind);
  },

  async vpn4tvNetworks(): Promise<KnownNetwork[]> {
    return await networksNow();
  },

  async vpn4tvSaveKeys(): Promise<boolean> {
    const result = await dialog.showSaveDialog({
      defaultPath: `VPN4TV keys ${new Date().toISOString().slice(0, 10)}.json`,
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    if (result.canceled || !result.filePath) {
      return false;
    }
    const keys: KeptKey[] = [];
    for (const profile of listProfiles()) {
      // One from before the text was kept goes as the configuration made of it.
      const key =
        profile.remoteUrl ??
        (await readIfExists(pastedTextPath(profile.id))) ??
        (await readFile(contentPath(profile.id), "utf-8"));
      keys.push({ name: profile.name, key });
    }
    await writeFile(result.filePath, writeKeys(keys), { mode: 0o600 });
    return true;
  },

  async vpn4tvTakeKeys(): Promise<number | null> {
    const result = await dialog.showOpenDialog({
      filters: [{ name: "VPN4TV", extensions: ["json", ...KEY_FILE_EXTENSIONS] }],
      properties: ["openFile"],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    const { name, text } = await readKeyFile(result.filePaths[0]);
    return await takeKeys(readKeys(text) ?? [{ name, key: text }]);
  },

  // VPN4TV: what is running right now, so split tunnelling can be set up by
  // ticking applications instead of typing executable names.
  async vpn4tvRunningApplications(): Promise<string[]> {
    return runningApplications();
  },

  // VPN4TV: pick an application that is not running at the moment.
  async vpn4tvPickApplication(): Promise<string | null> {
    return pickApplication();
  },

  // VPN4TV: «Send to support» on the Logs screen (as on Android and the Apple apps), or at an error: without lines.
  async vpn4tvSendSupportReport(shown: unknown): Promise<SupportReportResult> {
    return sendSupportReport(shown ?? (await logLines()));
  },

  // VPN4TV: the manual paste box the mobile clients have. A bare link becomes a
  // remote profile so it keeps updating itself; anything else (proxy URIs,
  // base64, a plain config) is converted once into a local profile.
  async vpn4tvImportManual(name: string, text: string): Promise<string> {
    return importPastedContent(name === "" ? nameOfLink(text.trim()) : name, text);
  },

  // VPN4TV: the key in the clipboard; false when there is no text in it.
  async vpn4tvPasteKey(): Promise<boolean> {
    const text = clipboard.readText().trim();
    if (text === "") {
      return false;
    }
    await importPastedContent(nameOfLink(text), text);
    return true;
  },

  // VPN4TV: a file dropped on the window or pasted into it.
  async vpn4tvImportFile(fileName: string, text: string): Promise<void> {
    await importPastedContent(keyFileName(fileName, text), text);
  },

  /** VPN4TV: the key our server gives out that is here already, the chosen one first: paying renews it, no second one is needed. */
  async vpn4tvOwnKey(): Promise<string | null> {
    const own = listProfiles().filter(({ remoteUrl }) => remoteUrl !== undefined && isOwnServer(remoteUrl));
    return (own.find(({ id }) => id === selectedProfileId()) ?? own[0])?.id ?? null;
  },

  async create(init: ProfileCreate): Promise<ProfileMetadata> {
    const profile: ProfileMetadata = {
      id: crypto.randomUUID(),
      name: uniqueName(init.name),
      type: init.type,
      autoUpdate: init.autoUpdate ?? init.type === "remote",
      autoUpdateIntervalMinutes:
        init.autoUpdateIntervalMinutes ?? DEFAULT_UPDATE_INTERVAL_MINUTES,
    };
    let content: string;
    if (init.type === "remote") {
      if (!init.remoteUrl) {
        throw new Error("missing remote URL");
      }
      profile.remoteUrl = init.remoteUrl;
      content = await fetchRemoteContent(init.remoteUrl, profile.id, true);
      await checkConfig(content);
      profile.lastUpdated = Date.now();
    } else {
      content = init.content ?? "{}";
      if (init.content !== undefined) {
        await checkConfig(content);
      }
    }
    return await insertProfile(profile, content);
  },

  async updateMetadata(id: string, patch: ProfileMetadataPatch): Promise<void> {
    await runProfileOperation(id, async () => {
      const profile = findProfile(id);
      let remoteContent: string | null = null;
      if (
        patch.remoteUrl !== undefined &&
        profile.type === "remote" &&
        patch.remoteUrl !== profile.remoteUrl
      ) {
        remoteContent = await fetchRemoteContent(patch.remoteUrl, id);
        await checkConfig(remoteContent);
        await atomicWriteFile(contentPath(id), remoteContent);
        refreshPlan.came(id);
      }
      const store = settingsDatabase();
      store.transaction(() => {
        if (patch.name !== undefined) {
          store
            .prepare("UPDATE profiles SET name = ? WHERE id = ?")
            .run(patch.name, id);
        }
        if (patch.remoteUrl !== undefined && profile.type === "remote") {
          store
            .prepare(
              "UPDATE profiles SET remote_url = ?, last_updated = ? WHERE id = ?",
            )
            .run(
              patch.remoteUrl,
              remoteContent === null
                ? (profile.lastUpdated ?? null)
                : Date.now(),
              id,
            );
        }
        if (patch.autoUpdate !== undefined) {
          store
            .prepare("UPDATE profiles SET auto_update = ? WHERE id = ?")
            .run(patch.autoUpdate ? 1 : 0, id);
        }
        if (patch.autoUpdateIntervalMinutes !== undefined) {
          store
            .prepare(
              "UPDATE profiles SET auto_update_interval_minutes = ? WHERE id = ?",
            )
            .run(
              Math.max(
                patch.autoUpdateIntervalMinutes,
                MINIMUM_UPDATE_INTERVAL_MINUTES,
              ),
              id,
            );
        }
      })();
      notifyChanged();
      reconfigureAutoUpdate();
      if (remoteContent !== null) {
        await reloadIfSelectedAndRunning(id);
      }
    });
  },

  async remove(id: string): Promise<void> {
    let successor: string | null = null;
    await runProfileOperation(id, async () => {
      findProfile(id);
      const store = settingsDatabase();
      forgetSubscriptionInfo(id);
      store.transaction(() => {
        store.prepare("DELETE FROM profiles WHERE id = ?").run(id);
        if (selectedProfileId() === id) {
          const firstRow = store
            .prepare("SELECT id FROM profiles ORDER BY item_order ASC LIMIT 1")
            .get() as { id: string } | undefined;
          successor = firstRow === undefined ? null : firstRow.id;
          writeSelectedProfileId(successor);
        }
      })();
      try {
        await unlink(contentPath(id));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
      await unlink(serversRecordPath(id)).catch(() => {});
      await unlink(pastedTextPath(id)).catch(() => {});
      notifyChanged();
      reconfigureAutoUpdate();
    });
    if (successor !== null) {
      followChosenKey(successor);
    }
  },

  async reorder(ids: string[]): Promise<void> {
    const store = settingsDatabase();
    store.transaction(() => {
      const currentIds = (
        store
          .prepare("SELECT id FROM profiles ORDER BY item_order ASC")
          .all() as { id: string }[]
      ).map((row) => row.id);
      const known = new Set(currentIds);
      const ordered = ids.filter((id) => known.has(id));
      const orderedSet = new Set(ordered);
      ordered.push(...currentIds.filter((id) => !orderedSet.has(id)));
      const updateOrderStatement = store.prepare(
        "UPDATE profiles SET item_order = ? WHERE id = ?",
      );
      for (const [index, id] of ordered.entries()) {
        updateOrderStatement.run(index, id);
      }
    })();
    notifyChanged();
  },

  async select(id: string): Promise<void> {
    await selectProfile(id);
  },

  async readContent(id: string): Promise<string> {
    findProfile(id);
    return await readFile(contentPath(id), "utf-8");
  },

  async writeContent(id: string, content: string): Promise<void> {
    await runProfileOperation(id, async () => {
      findProfile(id);
      await atomicWriteFile(contentPath(id), content);
      notifyChanged();
    });
  },

  async updateRemote(id: string): Promise<void> {
    await updateRemoteProfile(id);
  },

  async startService(): Promise<void> {
    connectAsked();
    await startSelectedProfile(true);
  },

  async takeOverService(): Promise<void> {
    if (desktopService === null) {
      throw new Error("daemon is not available");
    }
    await desktopService.takeOverService({});
    daemonState.retryConnection();
  },

  async pickImportFile(): Promise<{
    fileName: string;
    data: Uint8Array;
  } | null> {
    const result = await dialog.showOpenDialog({
      filters: [{ name: "sing-box profile", extensions: ["json", "bpf"] }],
      properties: ["openFile"],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    const filePath = result.filePaths[0];
    return { fileName: basename(filePath), data: await readFile(filePath) };
  },

  async importData(fileName: string, data: Uint8Array): Promise<void> {
    await importProfileData(fileName, data);
  },

  async decodeData(data: Uint8Array): Promise<{ name: string }> {
    const content = await applicationService.decodeProfile({ data });
    return { name: content.name };
  },

  async exportFile(id: string): Promise<boolean> {
    const profile = findProfile(id);
    const result = await dialog.showSaveDialog({
      defaultPath: `${profile.name}.json`,
      filters: [{ name: "sing-box configuration", extensions: ["json"] }],
    });
    if (result.canceled || !result.filePath) {
      return false;
    }
    await copyFile(contentPath(id), result.filePath);
    return true;
  },

  async exportData(id: string): Promise<boolean> {
    const profile = findProfile(id);
    const result = await dialog.showSaveDialog({
      defaultPath: `${profile.name}.bpf`,
      filters: [{ name: "sing-box profile", extensions: ["bpf"] }],
    });
    if (result.canceled || !result.filePath) {
      return false;
    }
    const data = await encodeProfileData(id);
    const cachePath = await writeApplicationCacheFile("share", ".bpf", data);
    await copyFile(cachePath, result.filePath);
    return true;
  },

  async encodeData(id: string): Promise<Uint8Array> {
    return await encodeProfileData(id);
  },
};

/** VPN4TV: create a profile from outside the IPC layer (Telegram onboarding). */
/**
 * VPN4TV: turn pasted or deep-linked content into a profile. A bare link
 * becomes a remote profile so it keeps updating itself; anything else is
 * converted once into a local one.
 */
export async function importPastedContent(name: string, text: string): Promise<string> {
  // vpn4tv:// wraps whatever the user would otherwise paste — unwrap before
  // deciding whether this is a subscription to keep updating or a one-off.
  // A key page (VPN Generator's) stays an address too, or turns into its servers.
  // A file with several keys of ours (keyBackup.ts), dropped or pasted whole.
  const kept = readKeys(text);
  if (kept !== null) {
    await takeKeys(kept);
    return selectedProfileId() ?? "";
  }
  const trimmed = unfoldKeyPage((decodeVpn4tvLink(text) ?? text).trim()).join("\n");
  if (isKeyAddress(trimmed)) {
    return (await createProfile({ name, type: "remote", remoteUrl: trimmed, autoUpdate: true })).id;
  }
  const id = crypto.randomUUID();
  const leftOut = new Map<string, string>();
  const content = await convertCheckedKeys(trimmed, undefined, (tag, reason) => leftOut.set(tag, reason));
  await checkConfig(content);
  // Before the profile is there: a running tunnel goes over to it at once.
  if (leftOut.size > 0) {
    leftOutOfKey.set(id, leftOut);
  }
  // As it was pasted: a later version of the app makes the key anew from it.
  await atomicWriteFile(pastedTextPath(id), trimmed).catch(() => {});
  const profile: ProfileMetadata = {
    id,
    name: uniqueName(name),
    type: "local",
    autoUpdate: false,
    autoUpdateIntervalMinutes: DEFAULT_UPDATE_INTERVAL_MINUTES,
  };
  return (await insertProfile(profile, content)).id;
}

/**
 * VPN4TV: keys as text into a config the core takes, without the server it
 * refuses, if there is one (vpn4tv/outboundSkip.ts).
 */
export async function convertCheckedKeys(
  text: string,
  profileId?: string,
  onSkip?: (tag: string, reason: string) => void,
): Promise<string> {
  const stored = profileId === undefined ? undefined : ((await readIfExists(contentPath(profileId))) ?? undefined);
  return await convertCheckedSubscription(text, stored, checkConfig, errorMessage, onSkip);
}

export async function createProfile(init: ProfileCreate): Promise<ProfileMetadata> {
  const create = handlers.create as (init: ProfileCreate) => Promise<ProfileMetadata>;
  return await create(init);
}

/**
 * VPN4TV: the key the bot sent, by its link. Downloaded once: the same answer
 * gives its name and how often to refresh it. (Up to 1.0.2 it was downloaded
 * for those first and then once more for the profile.)
 */
export async function createKeyProfile(
  remoteUrl: string,
  nameFor: (title: string | undefined) => string,
): Promise<ProfileMetadata> {
  const id = crypto.randomUUID();
  const { content, title, updateIntervalHours } = await fetchRemoteProfile(remoteUrl, id, undefined, false, true);
  await checkConfig(content);
  return await insertProfile(
    {
      id,
      name: uniqueName(nameFor(title)),
      type: "remote",
      remoteUrl,
      autoUpdate: true,
      autoUpdateIntervalMinutes: Math.max(60, (updateIntervalHours ?? 1) * 60),
      lastUpdated: Date.now(),
    },
    content,
  );
}

export function registerProfiles() {
  ipcMain.handle(
    PROFILES_CALL,
    async (
      _event,
      method: string,
      ...callArguments: unknown[]
    ): Promise<ProfilesResult> => {
      const handler = handlers[method];
      if (!handler) {
        return { ok: false, error: `unknown profiles method: ${method}` };
      }
      try {
        const value = await handler(...(callArguments as never[]));
        return { ok: true, value };
      } catch (error) {
        return { ok: false, error: errorInWords(error) };
      }
    },
  );
  reconfigureAutoUpdate();
  watchServiceForRussiaDirect();
  watchGeneration();
  keepMirrors();
}

// VPN4TV: «download the key now» (vpn4tv/generation.ts). The key server and its
// mirror are asked past the tunnel when there is one to go past (the number
// matters most when the tunnel carries nothing), then the app's usual way, a
// short wait each; the keys of our own server whose last download carried a
// number are refreshed like the refresh button does when the server's number
// has grown, that download past the tunnel first as well.
const GENERATION_WAIT_MILLISECONDS = 5_000;
const OWN_KEY_HOSTS = new Set(["api.vpn4tv.com", "bell.a4e.ar"]);

async function askGeneration(): Promise<GenerationAnswer | null> {
  const headers = { "User-Agent": `VPN4TV-Desktop/${__APP_VERSION__}` };
  const urls = ["https://api.vpn4tv.com/gen", "https://bell.a4e.ar/gen"];
  const way = wayPastTunnel();
  if (way !== null) {
    for (const url of urls) {
      try {
        const response = await pastTunnelFetch(way, url, {
          headers,
          timeoutMs: GENERATION_WAIT_MILLISECONDS,
          maximumBytes: 4096,
        });
        const answer = response.status === 200 ? parseGeneration(await response.text()) : null;
        if (answer !== null) {
          return answer;
        }
      } catch {
        // Passed over: the mirror next, then the usual way.
      }
    }
  }
  for (const url of urls) {
    const text = await resilientGet(url, headers, GENERATION_WAIT_MILLISECONDS, mirrors);
    const answer = text === null ? null : parseGeneration(text);
    if (answer !== null) {
      return answer;
    }
  }
  return null;
}

function ownKeyServer(remoteUrl: string | undefined): boolean {
  try {
    return remoteUrl !== undefined && OWN_KEY_HOSTS.has(new URL(remoteUrl).host);
  } catch {
    return false;
  }
}

function watchGeneration(): void {
  new GenerationWatch({
    schedule: (delayMs, action) => {
      setTimeout(action, delayMs).unref();
    },
    random: (untilMs) => Math.random() * untilMs,
    ask: askGeneration,
    known: () => {
      const known = new Map<string, number>();
      for (const profile of listProfiles()) {
        if (profile.type !== "remote" || !ownKeyServer(profile.remoteUrl)) {
          continue;
        }
        const generation = knownGeneration(profile.id);
        if (generation !== null) {
          known.set(profile.id, generation);
        }
      }
      return known;
    },
    refresh: async (id) => {
      try {
        console.info("vpn4tv: key refresh: the key server called for it");
        await updateRemoteProfile(id, true);
        return true;
      } catch (error) {
        console.warn("vpn4tv: key refresh on the server's call failed:", errorMessage(error));
        return false;
      }
    },
  }).start();
}
