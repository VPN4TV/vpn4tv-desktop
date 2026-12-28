// VPN4TV: where our key server is found: its name (api.vpn4tv.com), the mirror
// (bell.a4e.ar, which passes the same paths on), and the mirror's address for a
// network that finds neither name. The same three as in the Android and the
// Apple apps.

import { request as httpsRequest } from "node:https";

import { type WholeRequest, readAnswer } from "./httpAnswer";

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

/**
 * GET a link of ours from the mirror's address, no name asked for. The answer
 * comes as fetch would give it, whatever its status; anything else rejects.
 * [to] is another place and certificate for the tests.
 */
export function anchorFetch(
  url: string,
  request: WholeRequest,
  to: { ip: string; port: number; name: string; ca?: string } = INFRA_ANCHOR,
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
      headers: { ...request.headers, Host: to.name, Connection: "close" },
      agent: false,
    });
    const fail = (error: Error): void => {
      clearTimeout(timer);
      reject(error);
    };
    // Rejected here and not by the request's own error: one destroyed half way
    // through the body says "aborted", and one that got a 101 says nothing.
    const timer = setTimeout(() => {
      fail(Object.assign(new Error("no answer in time"), { name: "TimeoutError" }));
      get.destroy();
    }, request.timeoutMs);
    get.on("error", fail);
    get.once("response", (response) => {
      readAnswer(response, request.maximumBytes).then((answer) => {
        clearTimeout(timer);
        resolve(answer);
        get.destroy();
      }, fail);
    });
    get.end();
  });
}
