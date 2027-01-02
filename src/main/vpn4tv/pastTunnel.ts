// VPN4TV: a way past the tunnel for the app's own requests to the key servers,
// as Android has by tying a socket to the network under the VPN
// (HwidService.pastTheVpn).
//
// While the tunnel is up everything the app sends goes through it, the download
// of the key and the question about its generation included. A key whose
// servers are all gone leaves a tunnel that carries nothing, and through it the
// key could never get its new servers until the user turned the VPN off (Android
// report BSVV84, 2026-12-02; the four servers taken out of every key on
// 2026-12-14). A desktop process cannot tie a socket to the network under the
// tunnel in a way that holds on all three systems; the core can, it does so for
// every outbound of its own (auto_detect_interface). So the core is given one
// more inbound on the loopback, HTTP CONNECT with a password, and whatever
// arrives by it leaves by a direct outbound: the request goes out as it does
// with the VPN off.
//
// The inbound exists only while the service runs and only in the config as it
// is handed to the daemon: profiles on disk stay as they are. Its port is a
// free one found at each start and its password a random pair of that start
// (the loopback is open to every process of the machine, see bridgeAuth.ts);
// only TCP is let through, the rest is refused. The app keeps the way of the
// last start in its settings, so that a later run of the app (an update, a
// restart) still has it for a service the daemon kept running; a way that no
// longer holds fails at once and the request goes the usual way.
import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { type Socket, createServer } from "node:net";
import { connect as tlsConnect } from "node:tls";

import { type WholeRequest, readAnswer } from "./httpAnswer";
import { type Json, asObject, parseJsonObject, str } from "./support";

export const PAST_TUNNEL_INBOUND = "past-tunnel-in";
export const PAST_TUNNEL_OUTBOUND = "past-tunnel";
const LOOPBACK = "127.0.0.1";
const MAXIMUM_REDIRECTS = 5;

export interface PastTunnelWay {
  port: number;
  username: string;
  password: string;
}

/** A port of the loopback nothing listens on at the moment. */
function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, LOOPBACK, () => {
      const address = server.address();
      server.close(() => {
        if (address !== null && typeof address === "object") {
          resolve(address.port);
        } else {
          reject(new Error("no port"));
        }
      });
    });
  });
}

/** The way for one start of the service: a free port, a password of its own. */
export async function newPastTunnelWay(): Promise<PastTunnelWay> {
  return {
    port: await freeLoopbackPort(),
    username: randomBytes(8).toString("hex"),
    password: randomBytes(24).toString("hex"),
  };
}

/** A way as the settings keep it; null for anything else. */
export function parsePastTunnelWay(value: unknown): PastTunnelWay | null {
  const way = asObject(value);
  if (
    way === null ||
    typeof way.port !== "number" ||
    !Number.isInteger(way.port) ||
    way.port < 1 ||
    way.port > 65535 ||
    str(way, "username") === "" ||
    str(way, "password") === ""
  ) {
    return null;
  }
  return { port: way.port, username: str(way, "username"), password: str(way, "password") };
}

/**
 * The config with the inbound, its direct outbound and the two rules that go
 * before every other rule. Left as it is (applied: false) when it has no tun
 * inbound (nothing to go past), when its route does not make the core find the
 * network under the tunnel by itself (a direct outbound would loop into the
 * tunnel), or when it already has something by these names.
 */
export function applyPastTunnel(
  configContent: string,
  way: PastTunnelWay,
): { content: string; applied: boolean } {
  const untouched = { content: configContent, applied: false };
  const root = parseJsonObject(configContent);
  const route = root === null ? null : asObject(root.route);
  if (root === null || route === null || !Array.isArray(root.inbounds) || !Array.isArray(root.outbounds)) {
    return untouched;
  }
  const inbounds = root.inbounds as unknown[];
  const outbounds = root.outbounds as unknown[];
  const hasTun = inbounds.some((entry) => str(asObject(entry), "type") === "tun");
  const findsNetwork = route.auto_detect_interface === true || str(route, "default_interface") !== "";
  const taken =
    inbounds.some((entry) => str(asObject(entry), "tag") === PAST_TUNNEL_INBOUND) ||
    outbounds.some((entry) => str(asObject(entry), "tag") === PAST_TUNNEL_OUTBOUND);
  if (!hasTun || !findsNetwork || taken) {
    return untouched;
  }
  const rules = Array.isArray(route.rules) ? (route.rules as unknown[]) : [];
  const updated: Json = {
    ...root,
    inbounds: [
      ...inbounds,
      {
        type: "mixed",
        tag: PAST_TUNNEL_INBOUND,
        listen: LOOPBACK,
        listen_port: way.port,
        users: [{ username: way.username, password: way.password }],
      },
    ],
    outbounds: [...outbounds, { type: "direct", tag: PAST_TUNNEL_OUTBOUND }],
    route: {
      ...route,
      rules: [
        { inbound: [PAST_TUNNEL_INBOUND], network: ["tcp"], action: "route", outbound: PAST_TUNNEL_OUTBOUND },
        { inbound: [PAST_TUNNEL_INBOUND], action: "reject" },
        ...rules,
      ],
    },
  };
  return { content: JSON.stringify(updated, null, 2), applied: true };
}

/** True when a failed start names the inbound: the start is tried again without it. */
export function blamesPastTunnel(message: string): boolean {
  return message.includes(PAST_TUNNEL_INBOUND) || message.includes(PAST_TUNNEL_OUTBOUND);
}

/**
 * GET url past the tunnel: a CONNECT to its host through the inbound, TLS over
 * that for https, redirects followed. The answer comes as fetch would give it,
 * whatever its status; a failure on the way, a timeout or a body over
 * maximumBytes rejects.
 */
export async function pastTunnelFetch(
  way: PastTunnelWay,
  url: string,
  request: WholeRequest,
): Promise<Response> {
  const deadline = Date.now() + request.timeoutMs;
  let current = new URL(url);
  for (let hop = 0; ; hop++) {
    const left = deadline - Date.now();
    if (left <= 0) {
      throw new Error("past the tunnel: timeout");
    }
    const answer = await getOnce(way, current, request.headers ?? {}, left, request);
    const location = answer.headers.get("location");
    if ([301, 302, 303, 307, 308].includes(answer.status) && location !== null) {
      if (hop >= MAXIMUM_REDIRECTS) {
        throw new Error("past the tunnel: too many redirects");
      }
      current = new URL(location, current);
      continue;
    }
    return answer;
  }
}

function getOnce(
  way: PastTunnelWay,
  url: URL,
  headers: Record<string, string>,
  timeoutMs: number,
  { maximumBytes, connected, signal }: Pick<WholeRequest, "maximumBytes" | "connected" | "signal">,
): Promise<Response> {
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return Promise.reject(new Error(`past the tunnel: ${url.protocol} is not carried`));
  }
  const secure = url.protocol === "https:";
  const port = url.port !== "" ? Number(url.port) : secure ? 443 : 80;
  // URL keeps an IPv6 address in brackets; CONNECT wants them, TLS does not.
  const authority = `${url.hostname}:${port}`;
  return new Promise((resolve, reject) => {
    let tunnel: Socket | null = null;
    let settled = false;
    const finish = (error: Error | null, value?: Response): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (error !== null) {
        connect.destroy();
        tunnel?.destroy();
        reject(error);
      } else {
        resolve(value as Response);
      }
    };
    const abort = (): void => finish(new Error("past the tunnel: not waited for any more"));
    const timer = setTimeout(() => finish(new Error("past the tunnel: timeout")), timeoutMs);
    const connect = httpRequest({
      host: LOOPBACK,
      port: way.port,
      method: "CONNECT",
      path: authority,
      headers: {
        Host: authority,
        "Proxy-Authorization": `Basic ${Buffer.from(`${way.username}:${way.password}`).toString("base64")}`,
      },
      agent: false,
    });
    connect.once("error", (error) => finish(new Error(`past the tunnel: ${error.message}`)));
    connect.once("connect", (reply, socket) => {
      tunnel = socket;
      if (reply.statusCode !== 200) {
        finish(new Error(`past the tunnel: the core refused the connection (${reply.statusCode ?? "no status"})`));
        return;
      }
      socket.once("error", (error) => finish(new Error(`past the tunnel: ${error.message}`)));
      // No agent option here: with one, false included, Node makes the
      // connection itself and createConnection is not called, and the request
      // would leave the usual way, through the tunnel.
      const options = {
        host: url.hostname,
        port,
        method: "GET",
        path: `${url.pathname}${url.search}`,
        headers: { ...headers, Host: url.host, Connection: "close" },
      };
      const get = secure
        ? httpsRequest({
            ...options,
            createConnection: () =>
              tlsConnect({ socket, servername: url.hostname.replace(/^\[|\]$/g, "") }, () => connected?.()),
          })
        : httpRequest({ ...options, createConnection: () => socket });
      get.once("error", (error) => finish(new Error(`past the tunnel: ${error.message}`)));
      get.once("response", (response) => {
        readAnswer(response, maximumBytes).then(
          (answer) => {
            finish(null, answer);
            socket.destroy();
          },
          (error: Error) => finish(new Error(`past the tunnel: ${error.message}`)),
        );
      });
      get.end();
    });
    signal?.addEventListener("abort", abort);
    if (signal?.aborted) {
      abort();
      return;
    }
    connect.end();
  });
}
