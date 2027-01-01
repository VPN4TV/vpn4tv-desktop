import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import spawn, { sync as spawnSync } from "cross-spawn";
import {
  Arch,
  build as buildElectronApplication,
  Platform,
} from "electron-builder";

import { goCommand } from "./goCommand";
import { findBoxDirectory } from "./sing-box";
import { configureReproducibleBuild } from "./reproducibility";
import { readApplicationVersion, readGoVersion } from "./version";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const singBoxDirectory = findBoxDirectory();
const dashboardDirectory = path.join(repositoryRoot, "dashboard");
const signingConfigurationPath = path.join(
  repositoryRoot,
  "signing.local.json",
);
const developmentPackage = process.argv[2] === "dev";
const packageModeArgumentIndex = developmentPackage ? 3 : 2;
const packageMode = process.argv[packageModeArgumentIndex] ?? "win";
const packageArguments = process.argv
  .slice(packageModeArgumentIndex + 1)
  .filter((argument) => argument !== "--");

const sourceDateEpoch = configureReproducibleBuild([
  repositoryRoot,
  singBoxDirectory,
  dashboardDirectory,
]);
const goVersion = readGoVersion();

interface WindowsSigningConfiguration {
  certificateFile: string;
  certificatePassword: string;
  // VPN4TV: the company's code signing (Azure Artifact Signing); with it the
  // certificate file above is not used.
  artifactSigning?: ArtifactSigningSettings;
}

/**
 * VPN4TV: Azure Artifact Signing holds the key and signs a digest we send;
 * jsign does that from any system with Java, so the Windows packages are still
 * built on the Mac. The account's coordinates and the credentials of the
 * identity allowed to sign come from a file outside the repository:
 *
 *   AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET
 *   ARTIFACT_SIGNING_ENDPOINT   e.g. eus.codesigning.azure.net
 *   ARTIFACT_SIGNING_ACCOUNT, ARTIFACT_SIGNING_PROFILE
 *
 * signing.local.json: {"windows": {"artifactSigning": {"environmentFile":
 * "<that file>", "publisher": "<the certificate's organization>"}}}.
 */
interface ArtifactSigningSettings {
  publisher: string;
  jsign: string;
  endpoint: string;
  alias: string;
  /** Only the three AZURE_* credentials: they reach jsign and nothing else. */
  credentials: NodeJS.ProcessEnv;
}

const ARTIFACT_SIGNING_KEYS = [
  "AZURE_TENANT_ID",
  "AZURE_CLIENT_ID",
  "AZURE_CLIENT_SECRET",
  "ARTIFACT_SIGNING_ENDPOINT",
  "ARTIFACT_SIGNING_ACCOUNT",
  "ARTIFACT_SIGNING_PROFILE",
] as const;

function readArtifactSigningSettings(value: unknown): ArtifactSigningSettings {
  const settings = value as { environmentFile?: unknown; publisher?: unknown; jsign?: unknown };
  if (typeof settings.environmentFile !== "string" || settings.environmentFile === "") {
    throw new Error(`${path.basename(signingConfigurationPath)}: artifactSigning.environmentFile is missing`);
  }
  if (typeof settings.publisher !== "string" || settings.publisher === "") {
    throw new Error(`${path.basename(signingConfigurationPath)}: artifactSigning.publisher is missing`);
  }
  const environmentFile = settings.environmentFile.startsWith("~/")
    ? path.join(process.env.HOME ?? "", settings.environmentFile.slice(2))
    : path.resolve(repositoryRoot, settings.environmentFile);
  const values = new Map<string, string>();
  for (const line of fs.readFileSync(environmentFile, "utf-8").split("\n")) {
    const match = /^([A-Z_]+)=(.*)$/u.exec(line.trim());
    if (match !== null) {
      values.set(match[1]!, match[2]!);
    }
  }
  for (const key of ARTIFACT_SIGNING_KEYS) {
    if ((values.get(key) ?? "") === "") {
      throw new Error(`the signing environment file has no ${key}`);
    }
  }
  return {
    publisher: settings.publisher,
    jsign: typeof settings.jsign === "string" && settings.jsign !== "" ? settings.jsign : "jsign",
    endpoint: values.get("ARTIFACT_SIGNING_ENDPOINT")!,
    alias: `${values.get("ARTIFACT_SIGNING_ACCOUNT")!}/${values.get("ARTIFACT_SIGNING_PROFILE")!}`,
    credentials: {
      AZURE_TENANT_ID: values.get("AZURE_TENANT_ID")!,
      AZURE_CLIENT_ID: values.get("AZURE_CLIENT_ID")!,
      AZURE_CLIENT_SECRET: values.get("AZURE_CLIENT_SECRET")!,
    },
  };
}

/**
 * Signs one file in place. The credentials go to jsign through its environment
 * (it reads AZURE_* by itself), so they are in no command line; the time stamp
 * the three-day certificates need is added by jsign for this kind of store.
 * The service is on the network, hence the second and third try.
 */
async function signWithArtifactSigning(settings: ArtifactSigningSettings, filePath: string): Promise<void> {
  // A library that came signed by its maker (Microsoft's d3dcompiler_47.dll,
  // dxil.dll) keeps that signature: ours would replace it. The executables
  // are always ours to sign.
  if (filePath.toLowerCase().endsWith(".dll") && carriesAuthenticodeSignature(filePath)) {
    console.log(`[package] ${path.basename(filePath)} is signed by its maker, left as it is`);
    return;
  }
  const commandArguments = [
    "--storetype",
    "TRUSTEDSIGNING",
    "--keystore",
    settings.endpoint,
    "--alias",
    settings.alias,
    "--replace",
    filePath,
  ];
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await runCheckedConcurrent(settings.jsign, commandArguments, { ...process.env, ...settings.credentials });
      return;
    } catch (error) {
      lastError = error;
      console.warn(`[package] signing ${path.basename(filePath)}: attempt ${attempt} failed`);
      await new Promise((resolve) => setTimeout(resolve, attempt * 5_000));
    }
  }
  throw new Error(`sign ${path.basename(filePath)}`, { cause: lastError });
}

/**
 * Whether a Windows executable or library has a signature inside: a
 * certificate table (data directory 4 of the PE header) that is not empty.
 * Says nothing about whose it is or whether it holds.
 */
function carriesAuthenticodeSignature(filePath: string): boolean {
  const file = fs.readFileSync(filePath);
  if (file.length < 0x40 || file.readUInt16LE(0) !== 0x5a4d) {
    return false;
  }
  const header = file.readUInt32LE(0x3c);
  if (header + 24 + 2 > file.length || file.readUInt32LE(header) !== 0x00004550) {
    return false;
  }
  const optionalHeader = header + 24;
  const magic = file.readUInt16LE(optionalHeader);
  // The data directories follow 96 bytes of a 32-bit optional header and 112
  // of a 64-bit one; each entry is an address and a size.
  const directories = optionalHeader + (magic === 0x20b ? 112 : 96);
  const certificateTable = directories + 4 * 8;
  if (certificateTable + 8 > file.length) {
    return false;
  }
  return file.readUInt32LE(certificateTable) !== 0 && file.readUInt32LE(certificateTable + 4) !== 0;
}

/**
 * VPN4TV: NSIS's own libraries, which the installer unpacks into a temporary
 * folder and loads there. They come unsigned, and electron-builder signs what
 * goes into the application, not these. An installer meant for the Microsoft
 * Store has every executable and library in it signed.
 */
const NSIS_LIBRARIES = [
  "StdUtils.dll",
  "System.dll",
  "UAC.dll",
  "WinShell.dll",
  "nsDialogs.dll",
  "nsExec.dll",
  "nsis7z.dll",
] as const;

/**
 * A copy of electron-builder's NSIS with those libraries signed, and the
 * environment that makes electron-builder take it. A copy, because the original
 * lies in a cache shared with every other project of this machine. It is kept
 * between builds: a library that carries a signature is not signed again.
 */
async function stageSignedNsis(settings: ArtifactSigningSettings): Promise<NodeJS.ProcessEnv> {
  const configuration = fs.readFileSync(path.join(repositoryRoot, "electron-builder.yml"), "utf-8");
  const version = /^toolsets:\n(?:[ \t]+.*\n)*?[ \t]+nsis:[ \t]*"([^"]+)"/mu.exec(configuration)?.[1];
  if (version === undefined) {
    throw new Error("electron-builder.yml names no NSIS version");
  }
  const requireFromBuilder = createRequire(createRequire(import.meta.url).resolve("electron-builder"));
  const toolset = requireFromBuilder("app-builder-lib/out/toolsets/windows") as {
    getNsisPluginsPath(nsis: string): Promise<string>;
  };
  const originalDirectory = path.resolve(await toolset.getNsisPluginsPath(version), "..", "..");
  const nsisDirectory = path.join(repositoryRoot, "bin", "windows", `nsis-${version}`);
  if (!fs.existsSync(nsisDirectory)) {
    const partialDirectory = `${nsisDirectory}.part`;
    fs.rmSync(partialDirectory, { recursive: true, force: true });
    fs.cpSync(originalDirectory, partialDirectory, { recursive: true });
    fs.renameSync(partialDirectory, nsisDirectory);
  }
  for (const library of NSIS_LIBRARIES) {
    const libraryPath = path.join(nsisDirectory, "windows", "Plugins", "x86-unicode", library);
    if (!carriesAuthenticodeSignature(libraryPath)) {
      await signWithArtifactSigning(settings, libraryPath);
    }
    if (!carriesAuthenticodeSignature(libraryPath)) {
      throw new Error(`${library} of NSIS is still unsigned`);
    }
  }
  return {
    ELECTRON_BUILDER_NSIS_DIR: nsisDirectory,
    ELECTRON_BUILDER_NSIS_RESOURCES_DIR: nsisDirectory,
  };
}

function goEnvironment(): NodeJS.ProcessEnv {
  return { ...process.env, GOTOOLCHAIN: goVersion };
}

// VPN4TV: every platform packs into its own release/<platform> and stages its
// binaries in its own bin/<goos>, so mac, Windows and Linux can be packaged at
// the same time from one checkout.
function releaseDirectory(platform: "mac" | "win" | "linux"): string {
  return path.join("release", platform);
}

// Set by a caller that already ran `package.ts prebuild` (codegen + out/) once
// for all platforms: parallel packagers must not rebuild out/ under each other.
const applicationPrebuilt = process.env.VPN4TV_APP_PREBUILT === "1";

function buildApplication() {
  if (!applicationPrebuilt) {
    runChecked("electron-vite", ["build"]);
  }
}

function runChecked(
  command: string,
  commandArguments: string[],
  environment?: NodeJS.ProcessEnv,
  workingDirectory = repositoryRoot,
) {
  const result = spawnSync(command, commandArguments, {
    cwd: workingDirectory,
    stdio: "inherit",
    env: environment ?? process.env,
  });
  if (result.error) {
    throw new Error(`${command}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`${command} exited with code ${result.status ?? 1}`);
  }
}

function verifyGoVersion() {
  const result = spawnSync(goCommand(), ["env", "GOVERSION"], {
    cwd: singBoxDirectory,
    encoding: "utf-8",
    env: goEnvironment(),
  });
  if (result.error) {
    throw new Error(`go: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`go exited with code ${result.status ?? 1}`);
  }
  const actualVersion = result.stdout.trim();
  if (actualVersion !== goVersion) {
    throw new Error(
      `Go ${goVersion} is required, current version is ${actualVersion}`,
    );
  }
}

function runCheckedConcurrent(
  command: string,
  commandArguments: string[],
  environment?: NodeJS.ProcessEnv,
  workingDirectory = repositoryRoot,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArguments, {
      cwd: workingDirectory,
      stdio: "inherit",
      env: environment ?? process.env,
    });
    child.once("error", (error) =>
      reject(new Error(`${command}: ${error.message}`)),
    );
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(
        new Error(
          `${command} exited with ${signal === null ? `code ${code ?? 1}` : `signal ${signal}`}`,
        ),
      );
    });
  });
}

function ensureGenerated() {
  if (!fs.existsSync(path.join(repositoryRoot, "dashboard", "package.json"))) {
    throw new Error(
      "dashboard submodule is not initialized, run: git submodule update --init --recursive",
    );
  }
  if (!fs.existsSync(path.join(repositoryRoot, "dashboard", "node_modules"))) {
    runChecked("pnpm", ["-C", "dashboard", "install", "--frozen-lockfile"]);
  }
  runChecked("pnpm", ["-C", "dashboard", "generate"]);
  runChecked("pnpm", ["generate"]);
}

function buildBoxdd(
  goOperatingSystem: string,
  goArchitecture: string,
  outputPath: string,
): Promise<void> {
  const suffix = goOperatingSystem === "windows" ? ".exe" : "";
  if (!outputPath.endsWith(suffix)) {
    throw new Error(
      `invalid ${goOperatingSystem} daemon output path: ${outputPath}`,
    );
  }
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  // build_boxdd turns cgo on only when CC is set, and without cgo it drops
  // with_naive_outbound: a macOS daemon built that way rejects any profile
  // with a NaiveProxy server. Windows gets naive through purego instead.
  const environment = goEnvironment();
  if (goOperatingSystem === "darwin" && !environment.CC) {
    environment.CC = "clang";
  }
  return runCheckedConcurrent(
    goCommand(),
    [
      "run",
      "./cmd/internal/build_boxdd",
      `-target=${goOperatingSystem}/${goArchitecture}`,
      `-output=${outputPath}`,
      // VPN4TV: what the daemon compares an update's installer with. Without
      // it that is the core's version, which every installer of ours is
      // older than (1.0.0-beta.N against 1.14.0-…): the update from the app
      // stopped at "This installer is not newer" each time.
      `-application-version=${readApplicationVersion()}`,
    ],
    environment,
    singBoxDirectory,
  );
}

function portableExecutableMachine(filePath: string): number {
  const executable = fs.readFileSync(filePath);
  if (
    executable.length < 64 ||
    executable[0] !== 0x4d ||
    executable[1] !== 0x5a
  ) {
    throw new Error(`${filePath} is not a Windows executable`);
  }
  const headerOffset = executable.readUInt32LE(0x3c);
  if (
    headerOffset + 6 > executable.length ||
    executable[headerOffset] !== 0x50 ||
    executable[headerOffset + 1] !== 0x45 ||
    executable[headerOffset + 2] !== 0 ||
    executable[headerOffset + 3] !== 0
  ) {
    throw new Error(`${filePath} has an invalid Windows executable header`);
  }
  return executable.readUInt16LE(headerOffset + 4);
}

function verifyPortableExecutableArchitecture(
  filePath: string,
  expectedMachine: number,
) {
  const actualMachine = portableExecutableMachine(filePath);
  if (actualMachine !== expectedMachine) {
    throw new Error(
      `${filePath} has Windows machine 0x${actualMachine.toString(16)}, expected 0x${expectedMachine.toString(16)}`,
    );
  }
}

/**
 * Directory of the cronet-go library module for one platform, at the version
 * the sing-box checkout pins — the shared library has to match the Go side.
 */
function cronetModuleDirectory(goOperatingSystem: string, goArchitecture: string): string {
  const modulePath = `github.com/sagernet/cronet-go/lib/${goOperatingSystem}_${goArchitecture}`;
  const result = spawnSync(goCommand(), ["list", "-m", "-f", "{{.Dir}}", modulePath], {
    cwd: singBoxDirectory,
    encoding: "utf-8",
    env: goEnvironment(),
  });
  if (result.error) {
    throw new Error(`go: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `go exited with code ${result.status ?? 1}: ${(result.stderr || result.stdout).trim()}`,
    );
  }
  const moduleDirectory = result.stdout.trim();
  if (moduleDirectory === "") {
    throw new Error(`Go module has no source directory: ${modulePath}`);
  }
  return moduleDirectory;
}

function stageWindowsCronetLibrary(
  goArchitecture: string,
  builderArchitecture: string,
) {
  const sourcePath = path.join(cronetModuleDirectory("windows", goArchitecture), "libcronet.dll");
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`Cronet library does not exist: ${sourcePath}`);
  }
  const destinationPath = path.join(
    repositoryRoot,
    "bin",
    "windows",
    builderArchitecture,
    "libcronet.dll",
  );
  fs.rmSync(destinationPath, { force: true });
  fs.copyFileSync(sourcePath, destinationPath);
  fs.chmodSync(destinationPath, 0o644);
}

/**
 * VPN4TV: the TrustTunnel client ships next to the daemon. It is C++/Rust, so
 * it cannot be built into the daemon like the other bridges; a release binary
 * is fetched once (pinned checksum) and staged into bin/ for electron-builder.
 * The daemon looks for it beside itself.
 *
 * Our build (v1.1.5 of VPN4TV/trusttunnel-client, branch vpn4tv-desktop; vpn4tv.2 carries
 * upstream's fix of a crash in the QUIC ping, TRUST-710; vpn4tv.3 keeps an idle connection
 * to the server in use, with TCP keepalive on HTTP/2 and a health check on HTTP/3, where a
 * session silent for 74 s was dropped by both ends without the client noticing; vpn4tv.4
 * also checks an idle HTTP/2 session every 4 minutes, so the server does not close it after
 * its 10 idle minutes) reads
 * system_dns_servers, which the core sets to a dead end: the client's own
 * system DNS proxy listens on loopback with no credentials. The official
 * binary skips that key; to go back to it, point an entry at
 * https://github.com/TrustTunnel/TrustTunnelClient/releases/download/v1.1.5.
 * macOS (arm64 + x86_64) and Linux (zig, musl) are built on the Mac, Windows on
 * the Windows build box.
 */
const OUR_TRUSTTUNNEL = "https://bell.a4e.ar";
const TRUSTTUNNEL_ARCHIVES: Record<string, { base: string; file: string; sha256: string; member: string }> = {
  "darwin/universal": {
    base: OUR_TRUSTTUNNEL,
    file: "trusttunnel_client-v1.1.5-vpn4tv.4-macos-universal.tar.gz",
    sha256: "f8ce3d24d726dfeae6b1b8876e74d6733c6cdfe19362b1ec569c61ca3ec7d422",
    member: "trusttunnel_client-v1.1.5-vpn4tv.4-macos-universal/trusttunnel_client",
  },
  "linux/amd64": {
    base: OUR_TRUSTTUNNEL,
    file: "trusttunnel_client-v1.1.5-vpn4tv.4-linux-x86_64.tar.gz",
    sha256: "92144792ca561918d33e557c046a3c4bdb1e3e4b18b7a9aa37473b40400a74a1",
    member: "trusttunnel_client-v1.1.5-vpn4tv.4-linux-x86_64/trusttunnel_client",
  },
  "windows/amd64": {
    base: OUR_TRUSTTUNNEL,
    file: "trusttunnel_client-v1.1.5-vpn4tv.4-windows-x86_64.zip",
    sha256: "77448efa3cf99c37efcecd3f4bd0d82ad4d2b97692ebd860dfd08d23d28561af",
    member: "trusttunnel_client.exe",
  },
};

async function stageTrustTunnelClient(
  operatingSystem: "darwin" | "linux" | "windows",
  goArchitecture: string,
  destinationPath: string,
): Promise<void> {
  // The macOS build is universal; one archive serves both architectures.
  const key = operatingSystem === "darwin" ? "darwin/universal" : `${operatingSystem}/${goArchitecture}`;
  const archive = TRUSTTUNNEL_ARCHIVES[key];
  if (archive === undefined) {
    console.log(`[package] no TrustTunnel client for ${key}; tt:// links will not work on this build`);
    fs.rmSync(destinationPath, { force: true });
    return;
  }
  const cacheDirectory = path.join(repositoryRoot, ".cache", "trusttunnel");
  fs.mkdirSync(cacheDirectory, { recursive: true });
  const archivePath = path.join(cacheDirectory, archive.file);
  const { createHash } = await import("node:crypto");
  const checksum = () =>
    fs.existsSync(archivePath) ? createHash("sha256").update(fs.readFileSync(archivePath)).digest("hex") : "";
  if (checksum() !== archive.sha256) {
    const url = `${archive.base}/${archive.file}`;
    console.log(`[package] fetching ${url}`);
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`TrustTunnel client download failed: ${response.status} ${url}`);
    }
    fs.writeFileSync(archivePath, Buffer.from(await response.arrayBuffer()));
    if (checksum() !== archive.sha256) {
      fs.rmSync(archivePath, { force: true });
      throw new Error(`TrustTunnel client checksum mismatch for ${archive.file}`);
    }
  }
  const extractDirectory = fs.mkdtempSync(path.join(cacheDirectory, "extract-"));
  try {
    // bsdtar reads both tarballs and zip files.
    runChecked("tar", ["-xf", archivePath, "-C", extractDirectory, archive.member]);
    fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
    fs.rmSync(destinationPath, { force: true });
    fs.copyFileSync(path.join(extractDirectory, archive.member), destinationPath);
    fs.chmodSync(destinationPath, 0o755);
  } finally {
    fs.rmSync(extractDirectory, { recursive: true, force: true });
  }
}

function readWindowsSigningConfiguration(): WindowsSigningConfiguration | null {
  // VPN4TV: we have no Windows code-signing certificate yet. Without one the
  // build still works; SmartScreen just warns on first run.
  if (!fs.existsSync(signingConfigurationPath)) {
    console.warn(
      "[package] signing.local.json is absent: building an UNSIGNED package, SmartScreen will warn users",
    );
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(signingConfigurationPath, "utf-8"));
  } catch (error) {
    throw new Error(`read ${path.basename(signingConfigurationPath)}`, {
      cause: error,
    });
  }
  const windows = (value as { windows?: unknown } | null)?.windows;
  const artifactSigning = (windows as { artifactSigning?: unknown } | null)?.artifactSigning;
  if (typeof artifactSigning === "object" && artifactSigning !== null) {
    return {
      certificateFile: "",
      certificatePassword: "",
      artifactSigning: readArtifactSigningSettings(artifactSigning),
    };
  }
  if (
    typeof windows !== "object" ||
    windows === null ||
    typeof (windows as Record<string, unknown>).certificateFile !== "string" ||
    (windows as Record<string, unknown>).certificateFile === "" ||
    typeof (windows as Record<string, unknown>).certificatePassword !== "string"
  ) {
    throw new Error(
      `${path.basename(signingConfigurationPath)} has invalid Windows signing settings`,
    );
  }
  const configuration = windows as unknown as WindowsSigningConfiguration;
  const certificateFile = path.isAbsolute(configuration.certificateFile)
    ? configuration.certificateFile
    : path.resolve(repositoryRoot, configuration.certificateFile);
  if (!fs.existsSync(certificateFile)) {
    throw new Error(
      `Windows signing certificate does not exist: ${certificateFile}`,
    );
  }
  return { ...configuration, certificateFile };
}

async function runWindowsElectronBuilder(
  architecture: Arch,
  artifactArchitecture: string,
  signingConfiguration: WindowsSigningConfiguration | null,
): Promise<void> {
  const artifactName = `VPN4TV-Windows-\${version}-${artifactArchitecture}${developmentPackage ? "-dev" : ""}.\${ext}`;
  const unpackedDirectory = {
    x64: "win-unpacked",
    x86: "win-ia32-unpacked",
    arm64: "win-arm64-unpacked",
  }[artifactArchitecture];
  if (unpackedDirectory === undefined) {
    throw new Error(
      `unsupported Windows artifact architecture: ${artifactArchitecture}`,
    );
  }
  fs.rmSync(path.join(repositoryRoot, releaseDirectory("win"), unpackedDirectory), {
    recursive: true,
    force: true,
  });
  const previousBuildCacheSetting =
    process.env.ELECTRON_BUILDER_DISABLE_BUILD_CACHE;
  const previousArchiveFilter = process.env.ELECTRON_BUILDER_7Z_FILTER;
  process.env.ELECTRON_BUILDER_DISABLE_BUILD_CACHE = "true";
  if (architecture === Arch.arm64) {
    process.env.ELECTRON_BUILDER_7Z_FILTER = "BCJ2";
  }
  try {
    await buildElectronApplication({
      projectDir: repositoryRoot,
      targets: Platform.WINDOWS.createTarget("nsis", architecture),
      publish: "never",
      config: {
        compression: developmentPackage ? "store" : undefined,
        extends: path.join(repositoryRoot, "electron-builder.yml"),
        directories: { buildResources: "build", output: releaseDirectory("win") },
        extraMetadata: { version: readApplicationVersion() },
        npmRebuild: false,
        win:
          signingConfiguration === null
            ? { artifactName, forceCodeSigning: false }
            : signingConfiguration.artifactSigning !== undefined
              ? {
                  artifactName,
                  // The libraries too, not only the executables: Electron's
                  // come unsigned, and so does libcronet.dll.
                  signExts: [".dll"],
                  signtoolOptions: {
                    // Every file electron-builder signs (the executables, the
                    // libraries, the uninstaller, the installer) goes through
                    // this instead of a certificate file.
                    sign: (configuration: { path: string }) =>
                      signWithArtifactSigning(signingConfiguration.artifactSigning!, configuration.path),
                    publisherName: signingConfiguration.artifactSigning.publisher,
                    signingHashAlgorithms: ["sha256"],
                  },
                }
              : {
                  artifactName,
                  signtoolOptions: {
                    certificateFile: signingConfiguration.certificateFile,
                    certificatePassword: signingConfiguration.certificatePassword,
                  },
                },
        nsis: { artifactName, warningsAsErrors: false },
      },
    });
  } finally {
    if (previousBuildCacheSetting === undefined) {
      delete process.env.ELECTRON_BUILDER_DISABLE_BUILD_CACHE;
    } else {
      process.env.ELECTRON_BUILDER_DISABLE_BUILD_CACHE =
        previousBuildCacheSetting;
    }
    if (previousArchiveFilter === undefined) {
      delete process.env.ELECTRON_BUILDER_7Z_FILTER;
    } else {
      process.env.ELECTRON_BUILDER_7Z_FILTER = previousArchiveFilter;
    }
  }
}

const windowsArchitectures = [
  {
    goArchitecture: "amd64",
    builderArchitecture: Arch.x64,
    builderArchitectureName: "x64",
    artifactArchitecture: "x64",
    portableExecutableMachine: 0x8664,
    includesCronet: true,
  },
  {
    goArchitecture: "386",
    builderArchitecture: Arch.ia32,
    builderArchitectureName: "ia32",
    artifactArchitecture: "x86",
    portableExecutableMachine: 0x014c,
    includesCronet: false,
  },
  {
    goArchitecture: "arm64",
    builderArchitecture: Arch.arm64,
    builderArchitectureName: "arm64",
    artifactArchitecture: "arm64",
    portableExecutableMachine: 0xaa64,
    includesCronet: true,
  },
] as const;

async function packageWindowsArchitecture(artifactArchitecture: string) {
  const architecture = windowsArchitectures.find(
    (candidate) => candidate.artifactArchitecture === artifactArchitecture,
  );
  if (architecture === undefined) {
    throw new Error(`unknown Windows architecture: ${artifactArchitecture}`);
  }
  const stagedPaths = ["sing-box-daemon.exe"];
  if (architecture.includesCronet) {
    stagedPaths.push("libcronet.dll");
  }
  for (const stagedPath of stagedPaths) {
    verifyPortableExecutableArchitecture(
      path.join(
        repositoryRoot,
        "bin",
        "windows",
        architecture.builderArchitectureName,
        stagedPath,
      ),
      architecture.portableExecutableMachine,
    );
  }
  const signingConfiguration = readWindowsSigningConfiguration();
  const startedAt = Date.now();
  console.info(`[package:${artifactArchitecture}] electron-builder started`);
  await runWindowsElectronBuilder(
    architecture.builderArchitecture,
    architecture.artifactArchitecture,
    signingConfiguration,
  );
  console.info(
    `[package:${artifactArchitecture}] electron-builder completed in ${Math.round((Date.now() - startedAt) / 1000)}s`,
  );
}

async function packageWindows() {
  const requestedArchitectures = new Set(packageArguments);
  const supportedArchitectures = new Set<string>(
    windowsArchitectures.map(
      (architecture) => architecture.artifactArchitecture,
    ),
  );
  for (const architecture of requestedArchitectures) {
    if (!supportedArchitectures.has(architecture)) {
      throw new Error(`unknown Windows architecture: ${architecture}`);
    }
  }
  const selectedArchitectures = windowsArchitectures.filter(
    (architecture) =>
      requestedArchitectures.size === 0 ||
      requestedArchitectures.has(architecture.artifactArchitecture),
  );
  buildApplication();
  console.info(
    `[package] building Windows daemons concurrently: ${selectedArchitectures.map((architecture) => architecture.artifactArchitecture).join(", ")}`,
  );
  await Promise.all(
    selectedArchitectures.map(async (architecture) => {
      const outputPath = path.join(
        repositoryRoot,
        "bin",
        "windows",
        architecture.builderArchitectureName,
        "sing-box-daemon.exe",
      );
      await buildBoxdd("windows", architecture.goArchitecture, outputPath);
      verifyPortableExecutableArchitecture(
        outputPath,
        architecture.portableExecutableMachine,
      );
      await stageTrustTunnelClient(
        "windows",
        architecture.goArchitecture,
        path.join(path.dirname(outputPath), "trusttunnel_client.exe"),
      );
      const cronetLibraryPath = path.join(
        repositoryRoot,
        "bin",
        "windows",
        architecture.builderArchitectureName,
        "libcronet.dll",
      );
      if (architecture.includesCronet) {
        stageWindowsCronetLibrary(
          architecture.goArchitecture,
          architecture.builderArchitectureName,
        );
        verifyPortableExecutableArchitecture(
          cronetLibraryPath,
          architecture.portableExecutableMachine,
        );
      } else {
        fs.rmSync(cronetLibraryPath, { force: true });
      }
    }),
  );
  const artifactSigning = readWindowsSigningConfiguration()?.artifactSigning;
  const buildEnvironment = {
    ...process.env,
    ELECTRON_BUILDER_DISABLE_BUILD_CACHE: "true",
    ...(artifactSigning === undefined ? {} : await stageSignedNsis(artifactSigning)),
  };
  console.info(
    `[package] running electron-builder concurrently: ${selectedArchitectures.map((architecture) => architecture.artifactArchitecture).join(", ")}`,
  );
  const results = await Promise.allSettled(
    selectedArchitectures.map((architecture) =>
      runCheckedConcurrent(
        "tsx",
        [
          "scripts/package.ts",
          ...(developmentPackage ? ["dev"] : []),
          "win-architecture",
          architecture.artifactArchitecture,
        ],
        buildEnvironment,
      ),
    ),
  );
  const failure = results.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failure !== undefined) {
    throw failure.reason;
  }
}

const MAC_PRODUCT_NAME = "VPN4TV Desktop";

/**
 * electron-builder notarises the .app before it packs the DMG, so the image
 * itself stays unsigned and Gatekeeper rejects it on mount. Sign, notarise and
 * staple it here.
 */
function notarizeDiskImage(identity: string, artifactArchitecture: string) {
  const imagePath = path.join(
    repositoryRoot,
    releaseDirectory("mac"),
    `VPN4TV-macOS-${readApplicationVersion()}-${artifactArchitecture}.dmg`,
  );
  if (!fs.existsSync(imagePath)) {
    throw new Error(`disk image does not exist: ${imagePath}`);
  }
  runChecked("codesign", ["--sign", `Developer ID Application: ${identity}`, "--timestamp", imagePath]);
  const credentials =
    process.env.APPLE_KEYCHAIN_PROFILE !== undefined
      ? [
          "--keychain-profile",
          process.env.APPLE_KEYCHAIN_PROFILE,
          ...(process.env.APPLE_KEYCHAIN !== undefined ? ["--keychain", process.env.APPLE_KEYCHAIN] : []),
        ]
      : process.env.APPLE_API_KEY !== undefined
      ? [
          "--key",
          process.env.APPLE_API_KEY,
          "--key-id",
          process.env.APPLE_API_KEY_ID ?? "",
          "--issuer",
          process.env.APPLE_API_ISSUER ?? "",
        ]
      : [
          "--apple-id",
          process.env.APPLE_ID ?? "",
          "--password",
          process.env.APPLE_APP_SPECIFIC_PASSWORD ?? "",
          "--team-id",
          process.env.APPLE_TEAM_ID ?? "",
        ];
  runChecked("xcrun", ["notarytool", "submit", imagePath, ...credentials, "--wait"]);
  runChecked("xcrun", ["stapler", "staple", imagePath]);
}

const macArchitectures = [
  { goArchitecture: "arm64", builderArchitectureArgument: "--arm64", artifactArchitecture: "arm64" },
  { goArchitecture: "amd64", builderArchitectureArgument: "--x64", artifactArchitecture: "x64" },
] as const;

/**
 * VPN4TV: only a "Developer ID Application" certificate is accepted outside the
 * App Store and by notarytool. Apple Development / Apple Distribution
 * certificates in the keychain do NOT qualify, so the build falls back to an
 * ad-hoc signature and says so.
 */
function macSigningIdentity(): string | null {
  applyMacSigningConfiguration();
  const override = process.env.VPN4TV_MAC_IDENTITY;
  if (override !== undefined && override !== "") {
    return override;
  }
  const result = spawnSync("security", ["find-identity", "-v", "-p", "codesigning"], {
    encoding: "utf-8",
  });
  if (result.status !== 0) {
    return null;
  }
  // electron-builder wants the common name without the certificate-type prefix.
  const match = /"Developer ID Application: ([^"]+)"/u.exec(result.stdout);
  return match === null ? null : match[1];
}

/**
 * notarytool credentials. electron-builder reads them from the environment; we
 * also accept them from signing.local.json so both platforms are configured in
 * one gitignored file:
 *
 *   "mac": { "appleId": "…", "appSpecificPassword": "…", "teamId": "…" }
 *   "mac": { "keychainProfile": "…" }
 *
 * A keychain profile is the one `xcrun notarytool store-credentials <name>`
 * saved: the password stays in the login keychain and never reaches the
 * environment or a file.
 */
function macNotarizationConfigured(): boolean {
  applyMacSigningConfiguration();
  const {
    APPLE_ID,
    APPLE_APP_SPECIFIC_PASSWORD,
    APPLE_TEAM_ID,
    APPLE_API_KEY,
    APPLE_API_KEY_ID,
    APPLE_API_ISSUER,
    APPLE_KEYCHAIN_PROFILE,
  } = process.env;
  const withAppleId =
    APPLE_ID !== undefined && APPLE_APP_SPECIFIC_PASSWORD !== undefined && APPLE_TEAM_ID !== undefined;
  const withApiKey =
    APPLE_API_KEY !== undefined && APPLE_API_KEY_ID !== undefined && APPLE_API_ISSUER !== undefined;
  return withAppleId || withApiKey || (APPLE_KEYCHAIN_PROFILE !== undefined && APPLE_KEYCHAIN_PROFILE !== "");
}

function applyMacSigningConfiguration() {
  if (!fs.existsSync(signingConfigurationPath)) {
    return;
  }
  let mac: unknown;
  try {
    mac = (JSON.parse(fs.readFileSync(signingConfigurationPath, "utf-8")) as { mac?: unknown }).mac;
  } catch (error) {
    throw new Error(`read ${path.basename(signingConfigurationPath)}`, { cause: error });
  }
  if (typeof mac !== "object" || mac === null) {
    return;
  }
  const configuration = mac as Record<string, unknown>;
  const assign = (key: string, variable: string) => {
    const value = configuration[key];
    if (typeof value === "string" && value !== "" && process.env[variable] === undefined) {
      process.env[variable] = value;
    }
  };
  assign("appleId", "APPLE_ID");
  assign("appSpecificPassword", "APPLE_APP_SPECIFIC_PASSWORD");
  assign("teamId", "APPLE_TEAM_ID");
  assign("apiKey", "APPLE_API_KEY");
  assign("apiKeyId", "APPLE_API_KEY_ID");
  assign("apiIssuer", "APPLE_API_ISSUER");
  assign("keychainProfile", "APPLE_KEYCHAIN_PROFILE");
  const identity = configuration.identity;
  if (typeof identity === "string" && identity !== "" && process.env.VPN4TV_MAC_IDENTITY === undefined) {
    process.env.VPN4TV_MAC_IDENTITY = identity;
  }
}

/**
 * VPN4TV: VPN4TV_MAC_DAEMONS=<folder with arm64/ and x64/>, the daemons of an
 * earlier release, for a version that changes nothing in the core: they are
 * taken only if they are of the very commit the core stands at.
 */
function takeMacDaemon(sourcePath: string, outputPath: string) {
  const commit = spawnSync("git", ["rev-parse", "--short=9", "HEAD"], { cwd: singBoxDirectory, encoding: "utf-8" }).stdout.trim();
  if (commit === "" || !fs.readFileSync(sourcePath).includes(`-${commit}`)) {
    throw new Error(`${sourcePath} is not of the core's commit ${commit}`);
  }
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.copyFileSync(sourcePath, outputPath);
  fs.chmodSync(outputPath, 0o755);
}

async function packageMac() {
  const requestedArchitectures = new Set(packageArguments);
  const supported = new Set<string>(macArchitectures.map((entry) => entry.artifactArchitecture));
  for (const architecture of requestedArchitectures) {
    if (!supported.has(architecture)) {
      throw new Error(`unknown macOS architecture: ${architecture}`);
    }
  }
  const selected = macArchitectures.filter(
    (architecture) =>
      requestedArchitectures.size === 0 ||
      requestedArchitectures.has(architecture.artifactArchitecture),
  );
  const identity = macSigningIdentity();
  const notarize = identity !== null && macNotarizationConfigured();
  if (identity === null) {
    console.warn(
      "[package] no Developer ID Application certificate: building an AD-HOC signed app." +
        " Gatekeeper will block it on other Macs (Privacy & Security -> Open Anyway).",
    );
  } else if (!notarize) {
    const message =
      "signing with " +
      identity +
      " but NOT notarising: set APPLE_KEYCHAIN_PROFILE (a notarytool store-credentials profile)," +
      " or APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID" +
      " (or APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER).";
    // A release must not ship a DMG Gatekeeper rejects: release scripts set this.
    if (process.env.VPN4TV_REQUIRE_NOTARIZATION === "1") {
      throw new Error(message);
    }
    console.warn(`[package] ${message}`);
  }
  buildApplication();
  for (const architecture of selected) {
    const daemonPath = path.join(repositoryRoot, "bin", "darwin", "sing-box-daemon");
    if (process.env.VPN4TV_MAC_DAEMONS) {
      takeMacDaemon(path.join(process.env.VPN4TV_MAC_DAEMONS, architecture.artifactArchitecture, "sing-box-daemon"), daemonPath);
    } else {
      await buildBoxdd("darwin", architecture.goArchitecture, daemonPath);
    }
    await stageTrustTunnelClient(
      "darwin",
      architecture.goArchitecture,
      path.join(repositoryRoot, "bin", "darwin", "trusttunnel_client"),
    );
    runChecked("electron-builder", [
      "--mac",
      "dmg",
      // VPN4TV: the ZIP is what the in-app update (Squirrel.Mac) installs.
      "zip",
      architecture.builderArchitectureArgument,
      "--config",
      "electron-builder.yml",
      `--config.directories.output=${releaseDirectory("mac")}`,
      "--config.npmRebuild=false",
      // VPN4TV: the native SwiftUI client also installs as VPN4TV.app, and the
      // one that lands second replaces the other. Only macOS needs the suffix.
      `--config.productName=${MAC_PRODUCT_NAME}`,
      `--config.extraMetadata.version=${readApplicationVersion()}`,
      ...(identity === null
        ? ["--config.mac.identity=null", "--config.mac.hardenedRuntime=false"]
        : [`--config.mac.identity=${identity}`]),
      `--config.mac.notarize=${notarize ? "true" : "false"}`,
      ...(developmentPackage ? ["--config.compression=store"] : []),
      "--publish",
      "never",
    ]);
    if (notarize && identity !== null) {
      notarizeDiskImage(identity, architecture.artifactArchitecture);
    }
  }
}

const linuxArchitectures = [
  {
    goArchitecture: "amd64",
    builderArchitectureArgument: "--x64",
    artifactArchitecture: "x64",
  },
  {
    goArchitecture: "arm64",
    builderArchitectureArgument: "--arm64",
    artifactArchitecture: "arm64",
  },
  {
    goArchitecture: "arm",
    builderArchitectureArgument: "--armv7l",
    artifactArchitecture: "armv7l",
  },
] as const;

const linuxTargets = new Set(["deb", "rpm", "pacman"]);

/**
 * The Linux daemon is cross-built without cgo, so naive goes through purego
 * (see build_boxdd): stage libcronet.so beside it, where the loader looks
 * first. Architectures without a purego build get no library.
 */
function stageLinuxCronetLibrary(goArchitecture: string, destinationPath: string) {
  fs.rmSync(destinationPath, { force: true });
  if (goArchitecture !== "amd64" && goArchitecture !== "arm64") {
    return;
  }
  const sourcePath = path.join(cronetModuleDirectory("linux", goArchitecture), "libcronet.so");
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`Cronet library does not exist: ${sourcePath}`);
  }
  fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
  fs.copyFileSync(sourcePath, destinationPath);
  fs.chmodSync(destinationPath, 0o644);
}

async function packageLinux() {
  const requestedArchitectures = new Set<string>();
  const requestedTargets: string[] = [];
  const supportedArchitectures = new Set<string>(
    linuxArchitectures.map((architecture) => architecture.artifactArchitecture),
  );
  for (const argument of packageArguments) {
    if (supportedArchitectures.has(argument)) {
      requestedArchitectures.add(argument);
    } else if (linuxTargets.has(argument)) {
      requestedTargets.push(argument);
    } else {
      throw new Error(`unknown Linux package argument: ${argument}`);
    }
  }
  const selectedArchitectures = linuxArchitectures.filter(
    (architecture) =>
      requestedArchitectures.size === 0 ||
      requestedArchitectures.has(architecture.artifactArchitecture),
  );
  buildApplication();
  for (const architecture of selectedArchitectures) {
    await buildBoxdd(
      "linux",
      architecture.goArchitecture,
      path.join(repositoryRoot, "bin", "linux", "sing-box-daemon"),
    );
    await stageTrustTunnelClient(
      "linux",
      architecture.goArchitecture,
      path.join(repositoryRoot, "bin", "linux", "trusttunnel_client"),
    );
    stageLinuxCronetLibrary(
      architecture.goArchitecture,
      path.join(repositoryRoot, "bin", "linux", "libcronet.so"),
    );
    const argumentsList = [
      "--linux",
      ...requestedTargets,
      architecture.builderArchitectureArgument,
      "--config",
      "electron-builder.yml",
      `--config.directories.output=${releaseDirectory("linux")}`,
      "--config.npmRebuild=false",
      `--config.extraMetadata.version=${readApplicationVersion()}`,
      ...(developmentPackage
        ? [
            "--config.compression=store",
            "--config.linux.artifactName=SFL-${version}-${arch}-dev.${ext}",
            "--config.pacman.artifactName=SFL-${version}-${arch}-dev.pkg.tar.zst",
          ]
        : []),
      "--publish",
      "never",
    ];
    runChecked("electron-builder", argumentsList);
  }
}

async function main(): Promise<void> {
  console.info(`[package] SOURCE_DATE_EPOCH=${sourceDateEpoch}`);
  // A circular import throws at startup on whichever platform reaches the
  // module-scope read, so it must never reach a package.
  runChecked("node", ["scripts/check-cycles.mjs"]);
  verifyGoVersion();
  if (packageMode !== "win-architecture" && !applicationPrebuilt) {
    ensureGenerated();
  }
  switch (packageMode) {
    case "prebuild":
      // Codegen and out/ once, before packaging several platforms at once.
      runChecked("electron-vite", ["build"]);
      break;
    case "win":
      await packageWindows();
      break;
    case "win-architecture":
      await packageWindowsArchitecture(packageArguments[0] ?? "");
      break;
    case "linux":
      await packageLinux();
      break;
    case "mac":
      await packageMac();
      break;
    default:
      throw new Error(`unknown platform: ${packageMode}`);
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
