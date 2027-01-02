// VPN4TV: an answer read whole, in the shape fetch gives one. For the requests
// that need one limit for the headers and the body together, or a connection
// fetch cannot make (pastTunnel.ts, infra.ts).

import type { IncomingMessage } from "node:http";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";

const NO_BODY_STATUSES = new Set([204, 205, 304]);

/** The body as it is after decoding: the headers that described it on the wire go. */
function answer(status: number, statusText: string, received: Headers, body: Uint8Array): Response {
  if (status < 200 || status > 599) {
    throw new Error(`HTTP ${status}`);
  }
  const headers = new Headers(received);
  headers.delete("content-encoding");
  headers.delete("content-length");
  headers.delete("transfer-encoding");
  return new Response(NO_BODY_STATUSES.has(status) ? null : new Uint8Array(body), {
    status,
    // Response takes Latin letters alone; a server may well say «200 Готово».
    statusText: /^[\t\x20-\x7e\x80-\xff]*$/u.test(statusText) ? statusText : "",
    headers,
  });
}

/** Node's answer as a Response, whatever its status; a body over maximumBytes rejects. */
export function readAnswer(response: IncomingMessage, maximumBytes: number): Promise<Response> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    response.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maximumBytes) {
        response.destroy();
        reject(new Error(`response exceeds ${maximumBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    response.on("error", reject);
    response.once("end", () => {
      try {
        const headers = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          for (const one of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
            headers.append(name, one);
          }
        }
        let body = Buffer.concat(chunks, total);
        // No Accept-Encoding was sent; a server that compresses all the same is read too.
        const encoding = (headers.get("content-encoding") ?? "").trim().toLowerCase();
        if (encoding === "gzip" || encoding === "x-gzip") {
          body = gunzipSync(body);
        } else if (encoding === "br") {
          body = brotliDecompressSync(body);
        } else if (encoding === "deflate") {
          body = inflateSync(body);
        }
        resolve(answer(response.statusCode ?? 0, response.statusMessage ?? "", headers, body));
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
}

export interface WholeRequest {
  headers?: Record<string, string>;
  timeoutMs: number;
  maximumBytes: number;
  /** Called when the connection stands, TLS included (anchorFetch and pastTunnelFetch only). */
  connected?: () => void;
  /** Ends the request at once (anchorFetch and pastTunnelFetch only). */
  signal?: AbortSignal;
}

/**
 * fetch with one limit for the whole request, the body included: some networks
 * let the first kilobytes of an answer through and then go silent, and a limit
 * on the headers alone would wait for the rest forever.
 */
export async function wholeFetch(url: string, request: WholeRequest): Promise<Response> {
  const response = await fetch(url, {
    headers: request.headers,
    signal: AbortSignal.timeout(request.timeoutMs),
  });
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (response.body !== null) {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > request.maximumBytes) {
        await reader.cancel();
        throw new Error(`response exceeds ${request.maximumBytes} bytes`);
      }
      chunks.push(value);
    }
  }
  return answer(response.status, response.statusText, response.headers, Buffer.concat(chunks, total));
}
