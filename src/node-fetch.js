import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";

// The subset of fetch the relayer uses, on node:http and node:https. Node's
// built-in fetch (undici) compiles its HTTP parser to WebAssembly, which
// `node --jitless` does not provide; the services run with --jitless and
// MemoryDenyWriteExecute=true. Redirects are never followed: a 3xx is returned
// as such and rejected by the callers. No compression is requested. Every
// request opens its own connection: a pooled one may have been closed by the
// server while the keystore was being decrypted (about 50 s with --jitless),
// and the next request on it would fail.
export function nodeFetch(input, { method = "GET", body, headers = {}, signal } = {}) {
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(String(input)); } catch (error) { reject(error); return; }
    if (url.protocol !== "https:" && url.protocol !== "http:") { reject(new TypeError("unsupported protocol")); return; }
    if (signal?.aborted) { reject(abortError()); return; }
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const payload = body === undefined || body === null ? null : Buffer.from(String(body), "utf8");
    const outgoing = { ...headers, "accept-encoding": "identity" };
    if (payload) outgoing["content-length"] = String(payload.byteLength);
    const req = send(url, { method, headers: outgoing, agent: false }, (res) => {
      const values = res.headers;
      resolve({
        status: res.statusCode,
        ok: res.statusCode >= 200 && res.statusCode <= 299,
        redirected: false,
        headers: { get: (name) => { const v = values[String(name).toLowerCase()]; return v === undefined ? null : Array.isArray(v) ? v.join(", ") : String(v); } },
        body: Readable.toWeb(res),
        async text() { const parts = []; for await (const part of res) parts.push(part); return Buffer.concat(parts).toString("utf8"); },
        async json() { return JSON.parse(await this.text()); },
      });
    });
    const abort = () => req.destroy(abortError());
    signal?.addEventListener?.("abort", abort, { once: true });
    req.once("close", () => signal?.removeEventListener?.("abort", abort));
    req.once("error", reject);
    req.end(payload ?? undefined);
  });
}

function abortError() {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}
