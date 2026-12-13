// VPN4TV: a console client for the probes of the monitor.
//
// The monitor used to write the core's config for every kind of key by hand,
// and what it measured was not what a client does. This program makes the
// profile of one key with the client's own code (parser.ts and generator.ts,
// then the transforms profiles.ts applies at a start: the DNS probe, the
// pinned server names, the bridges' credentials) and runs it on the core and
// the bridges of the release: the same core commit and build tags as the
// Linux daemon, the same libcronet.so and trusttunnel_client.
//
// What differs from the desktop client, and only that:
//   - no TUN: a mixed (SOCKS5 + HTTP) inbound on the address given, so no root;
//   - one server: the groups "auto" (urltest) and "select" are left out, the
//     route's final outbound and the remote DNS go to the key's server itself;
//   - FakeDNS off (it serves the TUN), "Russia direct" not applied;
//   - the bridges listen on free ports instead of the fixed ones, so several
//     instances run side by side;
//   - the core is `sing-box run`, not the daemon: the same start of the
//     instance and of the bridges (cmd/sing-box/cmd_run.go in our core);
//   - the core carries the tag vpn4tv_probe: a gRPC stream the server never
//     answers says so in the log (a log line, the connection is untouched).
//
// Build: tools/monitor-client/build.sh. Usage: see USAGE below.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { applyBridgeAuth } from "../../src/main/vpn4tv/bridgeAuth";
import {
  injectProbedDns,
  injectResolvedHosts,
  preResolveHosts,
  probeDns,
  serverHosts,
  type ResolvedHostsStore,
} from "../../src/main/vpn4tv/dns";
import { BRIDGE_CONFIG_KEY, BRIDGE_PORTS, generateConfig } from "../../src/main/vpn4tv/generator";
import { parseSubscription, type ProxyConfig } from "../../src/main/vpn4tv/parser";
import { type Json, asObject, parseJsonObject, str } from "../../src/main/vpn4tv/support";

declare const __CLIENT_VERSION__: string;
declare const __DESKTOP_VERSION__: string;
declare const __DESKTOP_COMMIT__: string;
declare const __CORE_COMMIT__: string;
declare const __BUILT_AT__: string;

const USAGE = `vpn4tv-client: one VPN4TV key on a local SOCKS5/HTTP port, built and run as the desktop client does

  vpn4tv-client run     --listen 127.0.0.1:PORT [--workdir DIR] [--ready-timeout SECONDS] [--no-dns-probe] KEY
  vpn4tv-client config  [--run --listen 127.0.0.1:PORT] [--no-dns-probe] KEY
  vpn4tv-client version

KEY is one of:  --key 'URI'   |   --key-file FILE   |   the key on stdin

run      Stays in the foreground until SIGTERM or SIGINT. When the port and the bridge answer (TrustTunnel: when
         its client has connected to the server and stayed so for half a second) it prints one line
         to stdout:  READY {"listen":"127.0.0.1:PORT","tag":"…","type":"…","bridge":"xray"|"trusttunnel"|…|null}
         Everything else (the core's and the bridges' log, errors) goes to stderr. A start that fails ends with
         a non-zero code: 2 bad arguments or key, 3 the core did not start, 4 not ready in time,
         5 the TrustTunnel client stopped by itself (before or after READY: the server refused the key, say),
         otherwise the core's own code when it stops by itself.
config   Prints the profile the desktop client would store for this key. With --run: the profile \`run\` hands
         the core (no TUN, one server), with the DNS probe and the bridge credentials of this very call.
version  The client this program is built from and the core it runs.

--workdir       Where the core keeps its files for this instance (cache.db, the TrustTunnel config while it
                runs). Default: a new temporary folder, removed at the end.
--ready-timeout Seconds to wait for readiness, default 30.
--no-dns-probe  Leave the profile's DNS servers as generated and pin no server names (the client probes the
                DoH providers and pins the servers' names before every start; this skips both).
`;

interface Arguments {
  command: string;
  key?: string;
  keyFile?: string;
  listen?: string;
  workdir?: string;
  readyTimeoutSeconds: number;
  dnsProbe: boolean;
  runProfile: boolean;
}

class UsageError extends Error {}

function parseArguments(argv: string[]): Arguments {
  const result: Arguments = { command: argv[0] ?? "", readyTimeoutSeconds: 30, dnsProbe: true, runProfile: false };
  const value = (index: number, name: string): string => {
    const next = argv[index + 1];
    if (next === undefined) {
      throw new UsageError(`${name} needs a value`);
    }
    return next;
  };
  for (let index = 1; index < argv.length; index += 1) {
    const argument = argv[index];
    switch (argument) {
      case "--key":
        result.key = value(index, argument);
        index += 1;
        break;
      case "--key-file":
        result.keyFile = value(index, argument);
        index += 1;
        break;
      case "--listen":
        result.listen = value(index, argument);
        index += 1;
        break;
      case "--workdir":
        result.workdir = value(index, argument);
        index += 1;
        break;
      case "--ready-timeout": {
        const seconds = Number(value(index, argument));
        if (!Number.isFinite(seconds) || seconds <= 0) {
          throw new UsageError("--ready-timeout wants seconds");
        }
        result.readyTimeoutSeconds = seconds;
        index += 1;
        break;
      }
      case "--no-dns-probe":
        result.dnsProbe = false;
        break;
      case "--run":
        result.runProfile = true;
        break;
      default:
        throw new UsageError(`unknown argument: ${argument}`);
    }
  }
  return result;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readKey(arguments_: Arguments): Promise<string> {
  let key: string;
  if (arguments_.key !== undefined && arguments_.key !== "-") {
    key = arguments_.key;
  } else if (arguments_.keyFile !== undefined) {
    key = await readFile(arguments_.keyFile, "utf8");
  } else if (arguments_.key === "-" || !process.stdin.isTTY) {
    key = await readStdin();
  } else {
    throw new UsageError("no key: give --key, --key-file or the key on stdin");
  }
  key = key.trim();
  if (key === "") {
    throw new UsageError("the key is empty");
  }
  return key;
}

/** The one server of the key, as the client's parser reads it. */
function parseKey(key: string): ProxyConfig {
  const proxies = parseSubscription(key);
  if (proxies.length === 0) {
    throw new UsageError("the client's parser finds no server in this key");
  }
  if (proxies.length > 1) {
    throw new UsageError(`the key holds ${proxies.length} servers, this program runs one: pass them one by one`);
  }
  return proxies[0];
}

/** The profile the desktop client stores for this key: its defaults, nothing changed. */
export function clientProfile(proxy: ProxyConfig): string {
  return generateConfig([proxy], { fakeDns: true, lanBypass: true });
}

/** How long TrustTunnel's client has to stay connected before the tunnel counts as up. */
const TRUSTTUNNEL_SETTLE_MILLISECONDS = 500;

const GROUPS = new Set(["urltest", "selector"]);
const NOT_SERVERS = new Set(["urltest", "selector", "direct", "block", "dns"]);

export function parseListen(listen: string): { host: string; port: number } {
  const match = /^(.+):(\d+)$/u.exec(listen);
  const port = match === null ? Number.NaN : Number(match[2]);
  if (match === null || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new UsageError(`--listen wants ADDRESS:PORT, got ${listen}`);
  }
  return { host: match[1].replace(/^\[(.*)\]$/u, "$1"), port };
}

/**
 * The client's profile of one key turned into what a probe runs: a mixed
 * inbound in place of the TUN, no groups, everything to the key's server.
 * The outbound of the server and the bridge configs are the generator's,
 * untouched.
 */
export function probeProfile(proxy: ProxyConfig, listen: { host: string; port: number }): { content: string; tag: string } {
  const root = parseJsonObject(generateConfig([proxy], { fakeDns: false, lanBypass: true }));
  const outbounds = root === null ? null : (root.outbounds as unknown);
  if (root === null || !Array.isArray(outbounds)) {
    throw new Error("the generator gave no outbounds");
  }
  const servers = outbounds.map(asObject).filter((outbound) => outbound !== null && !NOT_SERVERS.has(str(outbound, "type")));
  if (servers.length !== 1) {
    throw new Error(`expected one server in the generated profile, found ${servers.length}`);
  }
  const tag = str(servers[0], "tag");
  const groups = new Set(
    outbounds.map(asObject).filter((outbound) => outbound !== null && GROUPS.has(str(outbound, "type"))).map((outbound) => str(outbound, "tag")),
  );
  const toServer = (name: unknown): unknown => (typeof name === "string" && groups.has(name) ? tag : name);

  const dns = asObject(root.dns);
  const dnsServers = dns === null ? null : (dns.servers as unknown);
  const route = asObject(root.route) ?? {};
  const updated: Json = {
    ...root,
    inbounds: [{ type: "mixed", tag: "mixed-in", listen: listen.host, listen_port: listen.port }],
    outbounds: outbounds.filter((outbound) => !GROUPS.has(str(asObject(outbound), "type"))),
    route: { ...route, final: tag },
  };
  if (dns !== null && Array.isArray(dnsServers)) {
    updated.dns = {
      ...dns,
      servers: dnsServers.map((server) => {
        const entry = asObject(server);
        return entry === null || !("detour" in entry) ? server : { ...entry, detour: toServer(entry.detour) };
      }),
    };
  }
  return { content: JSON.stringify(updated, null, 2), tag };
}

/** The loopback ports the bridges of a profile listen on, with the bridge's name. */
export function bridgePorts(content: string): Array<{ bridge: string; port: number }> {
  const bridges = asObject(parseJsonObject(content)?.[BRIDGE_CONFIG_KEY]);
  if (bridges === null) {
    return [];
  }
  const found: Array<{ bridge: string; port: number }> = [];
  for (const [bridge, value] of Object.entries(bridges)) {
    const config = asObject(value);
    const listeners = config === null ? undefined : ((bridge === "xray" ? config.inbounds : config.endpoints) as unknown);
    if (!Array.isArray(listeners)) {
      continue;
    }
    for (const listener of listeners) {
      const port = asObject(listener)?.port;
      if (typeof port === "number") {
        found.push({ bridge, port });
      }
    }
  }
  return found;
}

/**
 * The bridges on other ports: in their own configs and in the outbounds that
 * aim at them. The generator's ports are fixed (BRIDGE_PORTS), which two
 * instances on one machine cannot share.
 */
export function moveBridgePorts(content: string, moved: Map<number, number>): string {
  const root = parseJsonObject(content);
  const bridges = root === null ? null : asObject(root[BRIDGE_CONFIG_KEY]);
  const outbounds = root === null ? null : (root.outbounds as unknown);
  if (root === null || bridges === null || !Array.isArray(outbounds) || moved.size === 0) {
    return content;
  }
  const move = (listener: unknown): unknown => {
    const entry = asObject(listener);
    const port = entry?.port;
    return entry !== null && typeof port === "number" && moved.has(port) ? { ...entry, port: moved.get(port) } : listener;
  };
  const updatedBridges: Json = {};
  for (const [bridge, value] of Object.entries(bridges)) {
    const config = asObject(value);
    const field = bridge === "xray" ? "inbounds" : "endpoints";
    const listeners = config === null ? undefined : (config[field] as unknown);
    updatedBridges[bridge] = config !== null && Array.isArray(listeners) ? { ...config, [field]: listeners.map(move) } : value;
  }
  return JSON.stringify(
    {
      ...root,
      [BRIDGE_CONFIG_KEY]: updatedBridges,
      outbounds: outbounds.map((value) => {
        const outbound = asObject(value);
        const port = outbound?.server_port;
        return outbound !== null &&
          str(outbound, "server") === BRIDGE_PORTS.socksHost &&
          typeof port === "number" &&
          moved.has(port)
          ? { ...outbound, server_port: moved.get(port) }
          : value;
      }),
    },
    null,
    2,
  );
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, BRIDGE_PORTS.socksHost, () => {
      const address = server.address();
      server.close(() => {
        if (address !== null && typeof address === "object") {
          resolve(address.port);
        } else {
          reject(new Error("no free port"));
        }
      });
    });
  });
}

/** The last answers of the DoH chain for the servers' names, kept in the instance's folder. */
function hostsStore(workdir: string | undefined): ResolvedHostsStore {
  const file = workdir === undefined ? undefined : path.join(workdir, "resolved-hosts.json");
  return {
    async load() {
      if (file === undefined) {
        return {};
      }
      return JSON.parse(await readFile(file, "utf8")) as Record<string, string[]>;
    },
    async save(answers) {
      if (file !== undefined) {
        await writeFile(file, JSON.stringify(answers), { mode: 0o600 });
      }
    },
  };
}

/**
 * The profile `run` hands the core: probeProfile, then what the client does to
 * a profile at every start (profiles.ts, startServiceNow) as far as it applies
 * without a TUN: the DNS probe, the servers' names pinned through the DoH
 * chain, the bridges' credentials. The bridges go to free ports first.
 */
async function startProfile(
  proxy: ProxyConfig,
  listen: { host: string; port: number },
  options: { dnsProbe: boolean; workdir?: string },
): Promise<{ content: string; tag: string; bridges: Array<{ bridge: string; port: number }> }> {
  const probe = probeProfile(proxy, listen);
  let content = probe.content;
  if (options.dnsProbe) {
    const [probed, pinned] = await Promise.all([
      probeDns(),
      preResolveHosts(serverHosts(content), hostsStore(options.workdir)),
    ]);
    content = injectResolvedHosts(injectProbedDns(content, probed), pinned);
  }
  const moved = new Map<number, number>();
  for (const { port } of bridgePorts(content)) {
    let next = await freePort();
    while (next === listen.port || [...moved.values()].includes(next)) {
      next = await freePort();
    }
    moved.set(port, next);
  }
  content = applyBridgeAuth(moveBridgePorts(content, moved));
  return { content, tag: probe.tag, bridges: bridgePorts(content) };
}

function coreDirectory(): string {
  return process.env.VPN4TV_CORE_DIR ?? path.join(__dirname, "core");
}

function corePath(): string {
  const binary = path.join(coreDirectory(), "sing-box");
  if (!existsSync(binary)) {
    throw new Error(`the core is not at ${binary} (VPN4TV_CORE_DIR names another folder)`);
  }
  return binary;
}

function coreVersion(): string {
  const result = spawnSync(corePath(), ["version"], { encoding: "utf8" });
  if (result.status !== 0) {
    return `not runnable: ${(result.stderr || result.error?.message || "").trim()}`;
  }
  return result.stdout.trim();
}

function answers(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (result: boolean): void => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(1000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** One line at a time from a stream of the core to stderr; `seen` gets each line. */
function forward(stream: NodeJS.ReadableStream | null, seen: (line: string) => void): void {
  if (stream === null) {
    return;
  }
  let rest = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      process.stderr.write(`${line}\n`);
      seen(line);
    }
  });
  stream.on("end", () => {
    if (rest !== "") {
      process.stderr.write(`${rest}\n`);
      seen(rest);
    }
  });
}

/**
 * A program that ends the core once this process is gone, however it went: a
 * SIGKILL of this process would otherwise leave the core holding the port.
 */
function watchParent(core: ChildProcess): ChildProcess | null {
  if (core.pid === undefined || process.platform === "win32") {
    return null;
  }
  const watcher = spawn(
    "/bin/sh",
    ["-c", `while kill -0 ${process.pid} 2>/dev/null; do sleep 1; done; kill -TERM ${core.pid} 2>/dev/null`],
    { stdio: "ignore", detached: true },
  );
  watcher.unref();
  return watcher;
}

async function run(arguments_: Arguments): Promise<number> {
  if (arguments_.listen === undefined) {
    throw new UsageError("run needs --listen ADDRESS:PORT");
  }
  const listen = parseListen(arguments_.listen);
  const proxy = parseKey(await readKey(arguments_));
  const binary = corePath();

  const ownWorkdir = arguments_.workdir === undefined;
  const workdir = arguments_.workdir ?? mkdtempSync(path.join(tmpdir(), "vpn4tv-client-"));
  mkdirSync(workdir, { recursive: true, mode: 0o700 });
  const cleanUp = (): void => {
    if (ownWorkdir) {
      rmSync(workdir, { recursive: true, force: true });
    }
  };

  const profile = await startProfile(proxy, listen, { dnsProbe: arguments_.dnsProbe, workdir });
  // The profile goes to the core on its stdin: no file with the key on the disk.
  const core = spawn(binary, ["run", "-c", "stdin", "-D", workdir, "--disable-color"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const watcher = watchParent(core);
  let started = false;
  // TrustTunnel: its client refuses every request until it has connected to
  // the endpoint (the kill switch, as in the apps), so a port that answers is
  // not yet a tunnel that works. Its own log says when it has, and when it
  // gave up: an endpoint that takes the connection and then refuses the key
  // (Authorization Required) is "connected" for a fraction of a second, and
  // the client then ends while the core runs on with a dead outbound.
  const hasTrustTunnel = profile.bridges.some(({ bridge }) => bridge === "trusttunnel");
  let trustTunnelUpSince: number | null = hasTrustTunnel ? null : 0;
  let trustTunnelProblem = "";
  let stopping = false;
  let bridgeEnded: (reason: string) => void = () => {};
  const bridgeDied = new Promise<string>((resolve) => {
    bridgeEnded = resolve;
  });
  const seen = (line: string): void => {
    if (line.includes("sing-box started")) {
      started = true;
    }
    if (!hasTrustTunnel) {
      return;
    }
    if (line.includes("VPN_SS_CONNECTED")) {
      trustTunnelUpSince = Date.now();
    } else if (/VPN_SS_[A-Z_]+/u.test(line)) {
      trustTunnelUpSince = null;
    }
    const problem = /\] ([A-Z_0-9]+ \S+ .*(?:is fatal|Error on upstream|failed).*)$/u.exec(line);
    if (problem !== null) {
      trustTunnelProblem = problem[1];
    }
    if (!stopping && /VPNCORE vpn_close: \[\d+\] Done/u.test(line)) {
      bridgeEnded(trustTunnelProblem === "" ? "its log above says why" : trustTunnelProblem);
    }
  };
  forward(core.stdout, seen);
  forward(core.stderr, seen);
  core.stdin?.on("error", () => {});
  core.stdin?.end(profile.content);

  const exited = new Promise<number>((resolve) => {
    core.once("error", (error) => {
      process.stderr.write(`vpn4tv-client: the core did not start: ${error.message}\n`);
      resolve(3);
    });
    core.once("exit", (code, signal) => {
      if (stopping) {
        resolve(0);
      } else {
        process.stderr.write(`vpn4tv-client: the core stopped by itself (${signal ?? `code ${code}`})\n`);
        resolve(code !== null && code !== 0 ? code : 3);
      }
    });
  });
  const stop = (): void => {
    if (stopping) {
      return;
    }
    stopping = true;
    core.kill("SIGTERM");
    setTimeout(() => core.kill("SIGKILL"), 5000).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  process.on("SIGHUP", stop);

  const ready = (async (): Promise<boolean> => {
    const deadline = Date.now() + arguments_.readyTimeoutSeconds * 1000;
    const probeHost = listen.host === "0.0.0.0" ? "127.0.0.1" : listen.host === "::" ? "::1" : listen.host;
    while (Date.now() < deadline && core.exitCode === null && !stopping) {
      const trustTunnelUp = trustTunnelUpSince !== null && Date.now() - trustTunnelUpSince >= TRUSTTUNNEL_SETTLE_MILLISECONDS;
      if (started && (!hasTrustTunnel || trustTunnelUp) && (await answers(probeHost, listen.port))) {
        const bridgesUp = await Promise.all(profile.bridges.map(({ port }) => answers(BRIDGE_PORTS.socksHost, port)));
        if (bridgesUp.every(Boolean)) {
          return true;
        }
      }
      await sleep(100);
    }
    return false;
  })();

  const bridgeFailure = async (reason: string): Promise<number> => {
    process.stderr.write(`vpn4tv-client: the TrustTunnel client stopped by itself: ${reason}\n`);
    stop();
    await exited;
    return 5;
  };
  const first = await Promise.race([
    ready.then((ok) => ({ kind: "ready" as const, ok })),
    exited.then((code) => ({ kind: "exited" as const, code })),
    bridgeDied.then((reason) => ({ kind: "bridge" as const, reason })),
  ]);
  let code: number;
  if (first.kind === "exited") {
    code = first.code;
  } else if (first.kind === "bridge") {
    code = await bridgeFailure(first.reason);
  } else if (!first.ok) {
    const timedOut = !stopping;
    if (timedOut) {
      process.stderr.write(`vpn4tv-client: not ready in ${arguments_.readyTimeoutSeconds} s\n`);
    }
    stop();
    await exited;
    code = timedOut ? 4 : 0;
  } else {
    process.stdout.write(
      `READY ${JSON.stringify({
        listen: arguments_.listen,
        tag: profile.tag,
        type: proxy.type,
        bridge: profile.bridges[0]?.bridge ?? null,
      })}\n`,
    );
    const next = await Promise.race([
      exited.then((exitCode) => ({ kind: "exited" as const, exitCode })),
      bridgeDied.then((reason) => ({ kind: "bridge" as const, reason })),
    ]);
    code = next.kind === "exited" ? next.exitCode : await bridgeFailure(next.reason);
  }
  watcher?.kill();
  cleanUp();
  return code;
}

async function config(arguments_: Arguments): Promise<number> {
  const proxy = parseKey(await readKey(arguments_));
  if (!arguments_.runProfile) {
    process.stdout.write(`${clientProfile(proxy)}\n`);
    return 0;
  }
  if (arguments_.listen === undefined) {
    throw new UsageError("config --run needs --listen ADDRESS:PORT");
  }
  const profile = await startProfile(proxy, parseListen(arguments_.listen), {
    dnsProbe: arguments_.dnsProbe,
    workdir: arguments_.workdir,
  });
  process.stdout.write(`${profile.content}\n`);
  return 0;
}

function version(): number {
  const lines = [
    `vpn4tv-client ${__CLIENT_VERSION__} (built ${__BUILT_AT__})`,
    `client: VPN4TV-Desktop ${__DESKTOP_VERSION__}, parser and generator of commit ${__DESKTOP_COMMIT__}`,
    `core commit expected: ${__CORE_COMMIT__}`,
  ];
  let core: string;
  try {
    core = coreVersion();
  } catch (error) {
    core = error instanceof Error ? error.message : String(error);
  }
  lines.push(`core: ${core.split("\n").join("\n      ")}`);
  for (const file of ["trusttunnel_client", "libcronet.so"]) {
    lines.push(`${file}: ${existsSync(path.join(coreDirectory(), file)) ? "present" : "MISSING"}`);
  }
  process.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

export async function main(): Promise<number> {
  // The client's modules report through console.info and console.warn: stdout
  // is for the READY line and the profile only.
  const toStderr = (...values: unknown[]): void => {
    process.stderr.write(`${values.map((value) => (typeof value === "string" ? value : JSON.stringify(value))).join(" ")}\n`);
  };
  console.log = toStderr;
  console.info = toStderr;
  console.warn = toStderr;
  console.debug = toStderr;

  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === "help" || argv[0] === "--help" || argv[0] === "-h") {
    process.stdout.write(USAGE);
    return argv.length === 0 ? 2 : 0;
  }
  try {
    const arguments_ = parseArguments(argv);
    switch (arguments_.command) {
      case "run":
        return await run(arguments_);
      case "config":
        return await config(arguments_);
      case "version":
      case "--version":
        return version();
      default:
        throw new UsageError(`unknown command: ${arguments_.command}`);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`vpn4tv-client: ${error.message}\n`);
      return 2;
    }
    process.stderr.write(`vpn4tv-client: ${error instanceof Error ? error.message : String(error)}\n`);
    return 3;
  }
}
