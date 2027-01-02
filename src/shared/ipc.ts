export const DAEMON_UNARY = "daemon:unary";
export const DAEMON_STREAM_OPEN = "daemon:stream-open";
export const DAEMON_STREAM_SEND = "daemon:stream-send";
export const DAEMON_STREAM_END = "daemon:stream-end";
export const DAEMON_STREAM_CANCEL = "daemon:stream-cancel";
export const DAEMON_STREAM_EVENT = "daemon:stream-event";
export const DAEMON_STATE_GET = "daemon:state-get";
export const DAEMON_STATE_CHANGED = "daemon:state-changed";
export const DAEMON_RETRY = "daemon:retry";

export type DaemonConnectionPhase =
  | "connecting"
  | "connected"
  | "owned-by-other-user"
  | "unavailable"
  | "not-installed"
  | "not-running"
  | "version-mismatch";

export interface DaemonConnectionState {
  phase: DaemonConnectionPhase;
  errorMessage?: string;
  daemonVersion?: string;
  bundledDaemonVersion?: string;
}

export interface BridgeError {
  code: number;
  message: string;
}

export type UnaryResult = { ok: true; data: Uint8Array } | { ok: false; error: BridgeError };

export type StreamEvent =
  | { id: number; type: "message"; data: Uint8Array }
  | { id: number; type: "end"; error?: BridgeError };

export interface DaemonBridge {
  unary(
    service: string,
    method: string,
    header: [string, string][],
    request: Uint8Array,
  ): Promise<UnaryResult>;
  streamOpen(id: number, service: string, method: string, header: [string, string][]): void;
  streamSend(id: number, request: Uint8Array): void;
  streamEnd(id: number): void;
  streamCancel(id: number): void;
  onStreamEvent(listener: (event: StreamEvent) => void): () => void;
  getState(): Promise<DaemonConnectionState>;
  retryConnection(): void;
  onStateChanged(listener: (state: DaemonConnectionState) => void): () => void;
}

// VPN4TV: Telegram onboarding session (main process drives the poll).
export const VPN4TV_ONBOARDING_CALL = "vpn4tv:onboarding-call";
export const VPN4TV_ONBOARDING_EVENT = "vpn4tv:onboarding-event";
// VPN4TV: what keeps the VPN from working though the app is well (notices.ts), and
// an order for the window from outside (orders.ts).
export const VPN4TV_NOTICE = "vpn4tv:notice";
export const VPN4TV_OPEN = "vpn4tv:open";

export const PROFILES_CALL = "profiles:call";
export const PROFILES_CHANGED = "profiles:changed";
export const SERVERS_CALL = "servers:call";
export const PREFERENCES_CALL = "preferences:call";
export const PREFERENCES_CHANGED = "preferences:changed";
export const PREFERENCES_SNAPSHOT = "preferences:snapshot";

export const TERMINAL_WINDOW_OPEN = "terminal:window-open";
export const TERMINAL_WINDOW_CLOSE = "terminal:window-close";
export const TERMINAL_CLIPBOARD_READ = "terminal:clipboard-read";
export const TERMINAL_CLIPBOARD_WRITE = "terminal:clipboard-write";
export const TERMINAL_CONTEXT_MENU = "terminal:context-menu";

export const PROFILE_EDITOR_WINDOW_OPEN = "profile-editor:window-open";
export const PROFILE_EDITOR_WINDOW_CLOSE = "profile-editor:window-close";
export const PROFILE_EDITOR_WINDOW_DIRTY = "profile-editor:window-dirty";
export const PROFILE_EDITOR_WINDOW_CLOSE_REQUESTED = "profile-editor:window-close-requested";

export type TerminalContextMenuResult =
  | { action: "copy" }
  | { action: "paste"; text: string }
  | null;

export interface TerminalBridge {
  openWindow(route: string): Promise<void>;
  closeWindow(): void;
  readClipboardText(): Promise<string>;
  writeClipboardText(text: string): Promise<void>;
  openContextMenu(selectionText: string): Promise<TerminalContextMenuResult>;
}

export interface ProfileEditorBridge {
  openWindow(profileId: string, readOnly: boolean): Promise<void>;
  closeWindow(): void;
  setDirty(dirty: boolean): void;
  onCloseRequested(listener: () => void): () => void;
}

export const OPENCONNECT_BROWSER_AUTHENTICATE = "openconnect-browser:authenticate";
export const OPENCONNECT_BROWSER_CANCEL = "openconnect-browser:cancel";

export interface OpenConnectBrowserRequest {
  url: string;
  finalURL: string;
  cookieNames: string[];
  earlyCookieNames: string[];
  headerNames: string[];
  callbackURLPrefixes: string[];
}

export interface OpenConnectBrowserResult {
  finalURL: string;
  cookies: Array<{ name: string; value: string }>;
  headers: Array<{ name: string; values: string[] }>;
}

export interface OpenConnectBrowserBridge {
  authenticate(
    browserSessionID: string,
    storageID: string,
    request: OpenConnectBrowserRequest,
  ): Promise<OpenConnectBrowserResult | null>;
  cancel(browserSessionID: string): void;
}

export type ProfilesResult = { ok: true; value: unknown } | { ok: false; error: string };

export type ProfileType = "local" | "remote";

export interface ProfileMetadata {
  id: string;
  name: string;
  type: ProfileType;
  remoteUrl?: string;
  autoUpdate: boolean;
  autoUpdateIntervalMinutes: number;
  lastUpdated?: number;
}

export interface ProfilesState {
  selectedId: string | null;
  profiles: ProfileMetadata[];
}

export interface ProfileCreate {
  name: string;
  type: ProfileType;
  content?: string;
  remoteUrl?: string;
  autoUpdate?: boolean;
  autoUpdateIntervalMinutes?: number;
}

export interface ProfileMetadataPatch {
  name?: string;
  remoteUrl?: string;
  autoUpdate?: boolean;
  autoUpdateIntervalMinutes?: number;
}

/** VPN4TV: something to know beside the connection itself; the window has the words for it. */
export interface VPN4TVNotice {
  /** Once it has been closed it does not come again under this name. */
  id: string;
  kind: "clock" | "other-vpn" | "quiet-network" | "proxy" | "left-out";
  /** Of the other VPNs, the network or the servers. */
  names: string[];
  /** There is a page of the system settings for it. */
  settings: boolean;
}

/** VPN4TV: a screen asked for from outside: add a key, or add the one in the clipboard. */
export type VPN4TVOpenRequest = "add" | "paste";

/** VPN4TV: «Send to support»: sent now, kept to go by itself, or neither; the code is shown either way. */
export interface VPN4TVSupportReportResult {
  code: string;
  outcome: "sent" | "saved" | "failed";
}

export interface ProfilesBridge {
  list(): Promise<ProfilesState>;
  /** VPN4TV: expiry / traffic captured from the subscription headers. */
  vpn4tvSubscriptionInfo(id: string): Promise<VPN4TVSubscriptionInfo | null>;
  /** VPN4TV: stable per-install id, shown in About for support. */
  vpn4tvDeviceId(): Promise<string>;
  /** Import pasted proxy URIs, a subscription link, or a plain config. */
  vpn4tvImportManual(name: string, content: string): Promise<string>;
  /** VPN4TV: the key in the clipboard; false when there is no text in it. */
  vpn4tvPasteKey(): Promise<boolean>;
  /** VPN4TV: a file with a key, or with all the keys of this app. */
  vpn4tvImportFile(fileName: string, text: string): Promise<void>;
  /** VPN4TV: a key our server gives out that is here already; null without one. */
  vpn4tvOwnKey(): Promise<string | null>;
  /** Running executables, for setting up split tunnelling. */
  vpn4tvRunningApplications(): Promise<string[]>;
  /** VPN4TV: what keeps the VPN from working though the app is well. */
  vpn4tvNotice(): Promise<VPN4TVNotice | null>;
  vpn4tvCloseNotice(id: string): Promise<void>;
  vpn4tvNoticeSettings(kind: VPN4TVNotice["kind"]): Promise<void>;
  onVpn4tvNotice(listener: (notice: VPN4TVNotice | null) => void): () => void;
  onVpn4tvOpen(listener: (request: VPN4TVOpenRequest) => void): () => void;
  /** VPN4TV: the networks this computer is in. */
  vpn4tvNetworks(): Promise<{ id: string; name: string }[]>;
  /** VPN4TV: all the keys into one file, and back; how many new ones came, null when no file was picked. */
  vpn4tvSaveKeys(): Promise<boolean>;
  vpn4tvTakeKeys(): Promise<number | null>;
  /** Pick an application on disk; returns the name sing-box matches on. */
  vpn4tvPickApplication(): Promise<string | null>;
  /** «Send to support»: the Logs screen's lines (null: the app reads them itself) and this computer's state under a short code. */
  vpn4tvSendSupportReport(logLines: string[] | null): Promise<VPN4TVSupportReportResult>;
  create(init: ProfileCreate): Promise<ProfileMetadata>;
  updateMetadata(id: string, patch: ProfileMetadataPatch): Promise<void>;
  remove(id: string): Promise<void>;
  reorder(ids: string[]): Promise<void>;
  select(id: string): Promise<void>;
  readContent(id: string): Promise<string>;
  writeContent(id: string, content: string): Promise<void>;
  updateRemote(id: string): Promise<void>;
  startService(): Promise<void>;
  takeOverService(): Promise<void>;
  pickImportFile(): Promise<{ fileName: string; data: Uint8Array } | null>;
  exportFile(id: string): Promise<boolean>;
  importData(fileName: string, data: Uint8Array): Promise<void>;
  decodeData(data: Uint8Array): Promise<{ name: string }>;
  exportData(id: string): Promise<boolean>;
  encodeData(id: string): Promise<Uint8Array>;
  onChanged(listener: () => void): () => void;
}

export interface ServersBridge {
  load(): Promise<{ servers: Array<{ id: string; name: string; url: string; secret: string }>; activeId: string | null }>;
  save(state: { servers: Array<{ id: string; name: string; url: string; secret: string }>; activeId: string | null }): Promise<void>;
}

export interface PreferencesBridge {
  initial: Record<string, unknown>;
  set(name: string, value: unknown): Promise<void>;
  remove(name: string): Promise<void>;
  onChanged(listener: (name: string, value?: unknown) => void): () => void;
}

export const SETUP_CALL = "setup:call";

export interface SetupBridge {
  repairInstall(): Promise<boolean>;
  repairStart(): Promise<boolean>;
}

export const CORE_CALL = "core:call";

export interface WorkingDirectoryInfo {
  path: string;
  size: number;
}

export interface CoreInfo {
  version: string;
}

export interface CoreSecuritySettings {
  available: boolean;
  insecureModeEnabled: boolean;
}

export interface CoreBridge {
  info(): Promise<CoreInfo>;
  securitySettings(): Promise<CoreSecuritySettings>;
  setInsecureModeEnabled(enabled: boolean): Promise<void>;
  workingDirectory(): Promise<WorkingDirectoryInfo>;
  destroyWorkingDirectory(): Promise<void>;
}

export const REPORTS_CALL = "reports:call";

export interface CrashReportEntry {
  name: string;
  crashedAt: number;
  isRead: boolean;
}

export interface CrashReportFile {
  name: string;
  content: string;
  isBinary: boolean;
}

export interface CrashReportExportOptions {
  withConfiguration: boolean;
  withLog: boolean;
  encrypt: boolean;
}

export interface ReportArchive {
  fileName: string;
  data: Uint8Array;
  mediaType: string;
}

export interface OOMReportEntry {
  name: string;
  recordedAt: number;
  isRead: boolean;
}

export interface OOMReportFile {
  name: string;
  content: string;
  isProfile: boolean;
}

export interface ReportsBridge {
  list(): Promise<CrashReportEntry[]>;
  read(name: string): Promise<CrashReportFile[]>;
  markRead(name: string): Promise<void>;
  exportFile(name: string, options?: CrashReportExportOptions): Promise<boolean>;
  createArchive(name: string, options?: CrashReportExportOptions): Promise<ReportArchive>;
  remove(name: string): Promise<void>;
  removeAll(): Promise<void>;
  oomList(): Promise<OOMReportEntry[]>;
  oomRead(name: string): Promise<OOMReportFile[]>;
  oomMarkRead(name: string): Promise<void>;
  oomExportFile(name: string, options?: CrashReportExportOptions): Promise<boolean>;
  oomCreateArchive(name: string, options?: CrashReportExportOptions): Promise<ReportArchive>;
  oomRemove(name: string): Promise<void>;
  oomRemoveAll(): Promise<void>;
  triggerAppCrash(type: "js" | "native"): Promise<void>;
}

export const SETTINGS_CALL = "settings:call";
export const APP_CALL = "app:call";
export const APP_TITLE_BAR_OVERLAY = "app:title-bar-overlay";
export const DEEP_LINK_IMPORT = "app:deep-link-import";
export const PROFILE_FILE_IMPORT = "app:profile-file-import";

export interface TitleBarOverlayColors {
  color: string;
  symbolColor: string;
}

export type TraySpeedMode = "disabled" | "enabled" | "unified";

export interface DesktopSettings {
  speedMode: TraySpeedMode;
  openAtLogin: boolean;
  trayEnabled: boolean;
  trayInBackground: boolean;
  oomKillerEnabled: boolean;
  oomMemoryLimitMB: number;
  oomKillerKillConnections: boolean;
}

export interface SettingsBridge {
  get(): Promise<DesktopSettings>;
  setSpeedMode(mode: TraySpeedMode): Promise<void>;
  setOpenAtLogin(value: boolean): Promise<void>;
  setTrayEnabled(value: boolean): Promise<void>;
  setTrayInBackground(value: boolean): Promise<void>;
  setOOMKillerEnabled(value: boolean): Promise<void>;
  setOOMMemoryLimitMB(value: number): Promise<void>;
  setOOMKillerKillConnections(value: boolean): Promise<void>;
  cacheSize(): Promise<number>;
  clearCache(): Promise<void>;
}

export const UPDATES_CALL = "updates:call";
export const UPDATES_STATE_CHANGED = "updates:state-changed";
export const UPDATES_PRESENT = "updates:present";

export type UpdateTrack = "stable" | "beta";
export type UpdateInstallResult = "started" | "signer-mismatch" | "not-newer";

export interface AppUpdateInfo {
  versionName: string;
  releaseURL: string;
  downloadURL: string;
  releaseNotes: string;
  isPrerelease: boolean;
  fileSize: number;
}

export interface UpdatesState {
  supported: boolean;
  track: UpdateTrack;
  stableTrackAvailable: boolean;
  checkUpdateEnabled: boolean;
  prompted: boolean;
  info: AppUpdateInfo | null;
  checking: boolean;
  downloading: boolean;
  installing: boolean;
  downloadProgress: number;
}

export interface UpdatesBridge {
  state(): Promise<UpdatesState>;
  check(): Promise<AppUpdateInfo | null>;
  getGitHubToken(): Promise<string>;
  setGitHubToken(value: string): Promise<void>;
  downloadAndInstall(): Promise<UpdateInstallResult>;
  installWithElevation(): Promise<boolean>;
  setTrack(track: UpdateTrack): Promise<void>;
  setCheckUpdateEnabled(value: boolean): Promise<void>;
  setPrompted(): Promise<void>;
  markShown(): Promise<void>;
  onStateChanged(listener: (state: UpdatesState) => void): () => void;
  onPresentRequested(listener: () => void): () => void;
}

export interface DeepLinkImport {
  name: string;
  url: string;
}

export interface ProfileFileImport {
  fileName: string;
  data: Uint8Array;
}

export interface AppBridge {
  version(): Promise<string>;
  showMainWindow(): Promise<void>;
  closeTrayMenu(): Promise<void>;
  quit(): Promise<void>;
  setTitleBarOverlay(colors: TitleBarOverlayColors): void;
  onDeepLinkImport(listener: (request: DeepLinkImport) => void): () => void;
  onProfileFileImport(listener: (request: ProfileFileImport) => void): () => void;
}

export interface VPN4TVOnboardingSession {
  uuid: string;
  code: string;
  codeDisplay: string;
  qrLink: string;
  deepLink: string;
  proxyUrl: string | null;
}

export type VPN4TVOnboardingEvent =
  | { type: "user"; name: string }
  | { type: "imported"; profileName: string }
  | { type: "error"; message: string }
  | { type: "proxy"; link: string | null }
  | { type: "offline" }
  | { type: "online" }
  | { type: "expired" };

export interface VPN4TVSubscriptionInfo {
  upload?: number;
  download?: number;
  total?: number;
  expireEpochSec?: number;
}

export interface VPN4TVOnboardingBridge {
  start(): Promise<VPN4TVOnboardingSession>;
  restart(): Promise<VPN4TVOnboardingSession>;
  cancel(): Promise<void>;
  openExternal(link: string): Promise<void>;
  onEvent(listener: (event: VPN4TVOnboardingEvent) => void): () => void;
}

export interface DesktopBridge {
  vpn4tvOnboarding: VPN4TVOnboardingBridge;
  platform: string;
  daemon: DaemonBridge;
  setup: SetupBridge;
  core: CoreBridge;
  reports: ReportsBridge;
  profiles: ProfilesBridge;
  servers: ServersBridge;
  preferences: PreferencesBridge;
  terminal: TerminalBridge;
  profileEditor: ProfileEditorBridge;
  openConnectBrowser: OpenConnectBrowserBridge;
  settings: SettingsBridge;
  updates: UpdatesBridge;
  app: AppBridge;
}
