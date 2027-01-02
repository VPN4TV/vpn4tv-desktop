// VPN4TV: where our key server is found: its name (api.vpn4tv.com), the mirror
// (bell.a4e.ar, which passes the same paths on), and the mirror's address for a
// network that finds neither name. The same three as in the Android and the
// Apple apps.

import { request as httpsRequest } from "node:https";

import { type WholeRequest, readAnswer } from "./httpAnswer";

/** What of a link stays the same at every door of our key server, «/configs/…»; null for a link that is not ours. */
export function pathAtOurs(url: string): string | null {
  if (!isOwnServer(url)) {
    return null;
  }
  const { protocol, pathname, search } = new URL(url);
  return protocol === "https:" ? `${pathname}${search}` : null;
}

/** The mirror by its address, the TLS name and the certificate its own. */
export const INFRA_ANCHOR = { ip: "152.53.207.6", port: 443, name: "bell.a4e.ar" };
const INFRA_HOSTS = new Set(["api.vpn4tv.com", "bell.a4e.ar"]);

/** A link to our own key server or its mirror. */
export function isOwnServer(url: string): boolean {
  try {
    return INFRA_HOSTS.has(new URL(url).host);
  } catch {
    return false;
  }
}

/** api.vpn4tv.com → bell.a4e.ar mirror (bell proxies the same paths); any other link as it is. */
export function mirrorUrl(url: string): string {
  return url.replace("//api.vpn4tv.com/", "//bell.a4e.ar/");
}

/** The same link at our other address, whichever of the two it names; null for a link that is not ours. */
export function otherAddress(url: string): string | null {
  if (!isOwnServer(url)) {
    return null;
  }
  const mirror = mirrorUrl(url);
  return mirror !== url ? mirror : url.replace("//bell.a4e.ar/", "//api.vpn4tv.com/");
}

/** Where a connection goes: an address or a name, and the name TLS asks for. */
export interface Anchor {
  ip: string;
  port: number;
  name: string;
  ca?: string;
}

/** The place a link names, by its own name or by an address known for it. */
export function anchorOf(url: string, address?: string): Anchor {
  const { hostname, port } = new URL(url);
  return { ip: address ?? hostname, port: port === "" ? 443 : Number(port), name: hostname };
}

/**
 * GET a link from the address in [to], the mirror's when not given: for a
 * server of ours whose name is not to be asked for, and for a question of its
 * own connection. The answer comes as fetch would give it, whatever its status;
 * anything else rejects.
 */
export function anchorFetch(
  url: string,
  request: WholeRequest,
  to: Anchor = INFRA_ANCHOR,
): Promise<Response> {
  const { pathname, search } = new URL(url);
  return new Promise((resolve, reject) => {
    const get = httpsRequest({
      host: to.ip,
      port: to.port,
      servername: to.name,
      ca: to.ca,
      method: "GET",
      path: `${pathname}${search}`,
      headers: { ...request.headers, Host: to.port === 443 ? to.name : `${to.name}:${to.port}`, Connection: "close" },
      agent: false,
    });
    const abort = (): void => {
      fail(Object.assign(new Error("not waited for any more"), { name: "AbortError" }));
      get.destroy();
    };
    const fail = (error: Error): void => {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", abort);
      reject(error);
    };
    // Rejected here and not by the request's own error: one destroyed half way
    // through the body says "aborted", and one that got a 101 says nothing.
    const timer = setTimeout(() => {
      fail(Object.assign(new Error("no answer in time"), { name: "TimeoutError" }));
      get.destroy();
    }, request.timeoutMs);
    request.signal?.addEventListener("abort", abort);
    get.once("socket", (socket) => socket.once("secureConnect", () => request.connected?.()));
    get.on("error", fail);
    get.once("response", (response) => {
      readAnswer(response, request.maximumBytes).then((answer) => {
        clearTimeout(timer);
        request.signal?.removeEventListener("abort", abort);
        resolve(answer);
        get.destroy();
      }, fail);
    });
    if (request.signal?.aborted) {
      abort();
      return;
    }
    get.end();
  });
}
