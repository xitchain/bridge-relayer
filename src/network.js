import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { FetchRequest, JsonRpcProvider, getAddress, isHexString } from "ethers";

import { XITCOIN_RESPONSE_BYTES, boundedRequest, createBoundedGetFetch } from "./bounded-transport.js";
import { nodeFetch } from "./node-fetch.js";

function positiveInteger(value, label, minimum = 1) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum) {
    throw new Error(`${label} must be a safe integer >= ${minimum}`);
  }
  return number;
}

function normalizeUrl(value, { allowHttp = false } = {}) {
  const url = new URL(value);
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.username || url.password) throw new Error("RPC credentials must not be embedded in URLs");
  if (url.protocol !== "https:" && !(allowHttp && loopback && url.protocol === "http:")) {
    throw new Error("RPC URL must use HTTPS");
  }
  url.hash = "";
  return url;
}

function uniqueUrls(values, options) {
  if (!Array.isArray(values) || values.length < 2) throw new Error("at least two independent RPC URLs are required");
  const urls = values.map((value) => normalizeUrl(value, options));
  const origins = new Set(urls.map((url) => url.origin));
  if (origins.size !== urls.length) throw new Error("RPC URLs must use independent origins");
  return urls;
}

function hash(value, label) {
  const normalized = String(value).startsWith("0x") ? String(value) : `0x${value}`;
  if (!isHexString(normalized, 32)) throw new Error(`${label} must contain 32 bytes`);
  return normalized.toLowerCase();
}

// ethers' own HTTP client follows redirects, decompresses gzip without a
// bound and buffers whole bodies. Every ethers request made here goes through
// the bounded transport instead: identity encoding, no redirect, one overall
// deadline, bytes counted before they are kept (bounded-transport.js).
export function boundedEthersGetUrl({ timeoutMs = 10_000, maxBytes = 2 * 1024 * 1024, fetchImpl = nodeFetch } = {}) {
  return async function getUrl(request) {
    const body = request.body ? Buffer.from(request.body).toString("utf8") : undefined;
    const text = await boundedRequest(new URL(request.url), { method: request.method, body, timeoutMs, maxBytes, fetchImpl });
    return { statusCode: 200, statusMessage: "OK", headers: { "content-type": "application/json" }, body: new Uint8Array(Buffer.from(text, "utf8")) };
  };
}

function chainIdOf(value) {
  const text = String(value ?? "").toLowerCase();
  if (!/^0x(?:0|[1-9a-f][0-9a-f]{0,15})$/.test(text)) throw new Error("unexpected Cronos chain ID");
  return BigInt(text);
}

// ethers JsonRpcProviders for tools that need ethers contracts (preflight).
// The chain identity is asked of every origin with eth_chainId: a static
// network alone would never query it. Watchers use boundedCronosProviders.
export async function connectCronosProviders({
  urls,
  chainId = 25,
  timeoutMs = 10_000,
  allowHttp = false,
  providerFactory,
  fetchImpl = nodeFetch,
}) {
  const expectedChainId = BigInt(positiveInteger(chainId, "Cronos chain ID"));
  const rpcUrls = uniqueUrls(urls, { allowHttp });
  const timeout = positiveInteger(timeoutMs, "timeout");
  const makeProvider = providerFactory ?? ((url) => {
    const request = new FetchRequest(url);
    request.timeout = timeout;
    request.getUrlFunc = boundedEthersGetUrl({ timeoutMs: timeout, fetchImpl });
    return new JsonRpcProvider(
      request,
      { chainId: Number(expectedChainId), name: "cronos" },
      { staticNetwork: true, batchMaxCount: 1 },
    );
  });
  const providers = rpcUrls.map((url) => makeProvider(url.toString(), { timeoutMs: timeout }));
  const chains = await Promise.all(providers.map(async (provider) => chainIdOf(await provider.send("eth_chainId", []))));
  if (chains.some((chain) => chain !== expectedChainId)) throw new Error("unexpected Cronos chain ID");
  return providers;
}

export class CometBftHttpClient {
  constructor({
    url,
    chainId,
    decodeBlock,
    decodeTransaction,
    timeoutMs = 10_000,
    maxResponseBytes = XITCOIN_RESPONSE_BYTES,
    allowHttp = false,
    fetchImpl = null,
    onSkip = reportSkippedOutboundEvent,
  }) {
    if (!chainId) throw new Error("Xitcoin chain ID is required");
    if (typeof onSkip !== "function") throw new Error("skipped-event alert handler is invalid");
    this.onSkip = onSkip;
    if (typeof decodeBlock !== "function" || typeof decodeTransaction !== "function") {
      throw new Error("canonical Xitcoin decoders are required");
    }
    if (fetchImpl !== null && typeof fetchImpl !== "function") throw new Error("fetch implementation is invalid");
    this.url = normalizeUrl(url, { allowHttp });
    this.chainId = String(chainId);
    this.decodeBlock = decodeBlock;
    this.decodeTransaction = decodeTransaction;
    this.timeoutMs = positiveInteger(timeoutMs, "timeout");
    this.maxResponseBytes = positiveInteger(maxResponseBytes, "maximum response size");
    // Default: the bounded GET transport (no redirect, identity encoding, one
    // deadline, bytes bounded while streaming), never ethers' HTTP client.
    this.fetch = fetchImpl ?? createBoundedGetFetch({ timeoutMs: this.timeoutMs, maxBytes: this.maxResponseBytes });
  }

  async request(path, parameters = {}) {
    const target = new URL(path, this.url);
    for (const [key, value] of Object.entries(parameters)) target.searchParams.set(key, String(value));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response;
    let body;
    try {
      response = await this.fetch(target, {
        method: "GET",
        headers: { accept: "application/json" },
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`Xitcoin RPC returned HTTP ${response.status}`);
      const declaredLength = Number(response.headers?.get?.("content-length") ?? 0);
      if (declaredLength > this.maxResponseBytes) throw new Error("Xitcoin RPC response exceeds size limit");
      body = await response.text();
      if (Buffer.byteLength(body) > this.maxResponseBytes) throw new Error("Xitcoin RPC response exceeds size limit");
    } finally {
      clearTimeout(timer);
    }
    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      throw new Error("Xitcoin RPC returned invalid JSON");
    }
    if (payload.error) throw new Error(`Xitcoin RPC error: ${payload.error.message ?? "unknown error"}`);
    if (!payload.result) throw new Error("Xitcoin RPC response has no result");
    return payload.result;
  }

  async status() {
    const result = await this.request("/status");
    const chainId = String(result.node_info?.network ?? "");
    const height = positiveInteger(result.sync_info?.latest_block_height, "Xitcoin height", 0);
    if (chainId !== this.chainId) throw new Error("unexpected Xitcoin chain ID");
    if (![false, "false"].includes(result.sync_info?.catching_up)) {
      throw new Error("Xitcoin RPC is still catching up");
    }
    return { chainId, height };
  }

  async block(height) {
    const expectedHeight = positiveInteger(height, "Xitcoin block height", 0);
    const result = await this.request("/block", { height: expectedHeight });
    const actualHeight = positiveInteger(result.block?.header?.height, "Xitcoin block height", 0);
    if (actualHeight !== expectedHeight) throw new Error("Xitcoin RPC returned the wrong block height");
    const transactions = result.block?.data?.txs ?? [];
    if (!Array.isArray(transactions)) throw new Error("Xitcoin block transactions must be an array");
    const transactionHashes = transactions.map((encoded) => {
      const bytes = Buffer.from(String(encoded), "base64");
      if (bytes.length === 0) throw new Error("Xitcoin block contains an invalid transaction");
      return `0x${createHash("sha256").update(bytes).digest("hex")}`;
    });
    return {
      height: actualHeight,
      hash: hash(result.block_id?.hash, "Xitcoin block hash"),
      transactionHashes,
    };
  }

  async blockResults(height) {
    const expectedHeight = positiveInteger(height, "Xitcoin block height", 0);
    const result = await this.request("/block_results", { height: expectedHeight });
    const actualHeight = positiveInteger(result.height, "Xitcoin block results height", 0);
    if (actualHeight !== expectedHeight) throw new Error("Xitcoin RPC returned results for the wrong height");
    return result;
  }

  async outboundTransfers(fromHeight, toHeight) {
    const from = positiveInteger(fromHeight, "from height", 0);
    const to = positiveInteger(toHeight, "to height", 0);
    if (to < from) throw new Error("invalid Xitcoin scan range");
    const records = [];
    for (let height = from; height <= to; height += 1) {
      const [block, results] = await Promise.all([this.block(height), this.blockResults(height)]);
      const decoded = await this.decodeBlock({
        height,
        blockHash: block.hash,
        transactionHashes: block.transactionHashes,
        results,
        onSkip: this.onSkip,
      });
      if (!Array.isArray(decoded)) throw new Error("Xitcoin block decoder must return an array");
      records.push(...decoded.map((item) => ({ ...item, blockHeight: height, blockHash: block.hash })));
    }
    return records;
  }

  // Several burns may share one message index (two burns inside one authz
  // MsgExec): the request ID, unique on the chain, tells them apart.
  async outboundTransfer(transactionHash, messageIndex, requestId) {
    const transaction = hash(transactionHash, "Xitcoin transaction hash");
    const index = positiveInteger(messageIndex, "message index", 0);
    const request = hash(requestId, "Xitcoin request ID");
    const result = await this.request("/tx", { hash: transaction, prove: "false" });
    const height = positiveInteger(result.height, "Xitcoin transaction height", 0);
    const block = await this.block(height);
    const decoded = await this.decodeTransaction({ transactionHash: transaction, height, blockHash: block.hash, result,
      onSkip: this.onSkip });
    if (!Array.isArray(decoded)) throw new Error("Xitcoin transaction decoder must return an array");
    const record = decoded.find((item) => Number(item.messageIndex ?? 0) === index
      && hash(item.requestId, "Xitcoin request ID") === request);
    return record ? { ...record, blockHeight: height, blockHash: block.hash, transactionHash: transaction } : null;
  }
}

export function connectXitcoinClients({ urls, allowHttp = false, ...options }) {
  return uniqueUrls(urls, { allowHttp }).map((url) => new CometBftHttpClient({
    ...options,
    url: url.toString(),
    allowHttp,
  }));
}

function textAttribute(value) {
  const text = String(value ?? "");
  if (!/^[\x20-\x7e]+$/.test(text)) throw new Error("invalid Xitcoin event attribute encoding");
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(text) && text.length % 4 === 0) {
    const bytes = Buffer.from(text, "base64");
    const decoded = bytes.toString("utf8");
    const roundTrip = bytes.toString("base64");
    if (roundTrip === text && /^[\x20-\x7e]+$/.test(decoded)) return decoded;
  }
  return text;
}

// The attributes the relayer reads. Any other one is ignored, whatever its
// value or repetition: nested authz messages repeat `authz_msg_index`, and the
// chain may add attributes. A repeated attribute of this list still stops.
const OUTBOUND_ATTRIBUTES = Object.freeze(["request_id", "route_id", "sender", "destination", "amount", "nonce"]);
const READ_ATTRIBUTES = new Set([...OUTBOUND_ATTRIBUTES, "msg_index"]);

function attributes(event) {
  const result = new Map();
  for (const attribute of event.attributes ?? []) {
    let key;
    try { key = textAttribute(attribute.key); } catch { continue; } // never one of the names read here
    if (!READ_ATTRIBUTES.has(key)) continue;
    if (result.has(key)) throw new Error(`duplicate Xitcoin event attribute ${key}`);
    result.set(key, textAttribute(attribute.value));
  }
  return result;
}

// A well-formed outbound event whose values are not canonical (for example
// amount "010") is skipped and reported instead of failing the whole block:
// no transfer is created from it, every party using this decoder skips it the
// same way, and the alert names it for an operator. Structural problems
// (missing or duplicate attributes, unbound results) still stop the scan.
export function reportSkippedOutboundEvent(alert) {
  process.stderr.write(`${JSON.stringify(alert)}\n`);
}

function skipped(onSkip, details) {
  const alert = Object.freeze({ alert: "xitcoin_outbound_event_skipped", ...details });
  (typeof onSkip === "function" ? onSkip : reportSkippedOutboundEvent)(alert);
  return null;
}

function outboundEvent(event, transactionHash, fallbackMessageIndex = 0, { height = null, onSkip } = {}) {
  if (textAttribute(event.type) !== "bridge_outbound_burned") return null;
  const values = attributes(event);
  if (OUTBOUND_ATTRIBUTES.some((key) => !values.has(key))) throw new Error("incomplete Xitcoin outbound event");
  const transaction = hash(transactionHash, "Xitcoin transaction hash");
  const messageIndexText = values.get("msg_index") ?? String(fallbackMessageIndex);
  const where = { height, transactionHash: transaction, messageIndex: /^(0|[1-9][0-9]{0,8})$/.test(messageIndexText) ? Number(messageIndexText) : null };
  if (where.messageIndex === null) return skipped(onSkip, { ...where, reason: "noncanonical_message_index" });
  const amount = values.get("amount");
  const nonce = values.get("nonce");
  if (!/^[1-9][0-9]{0,77}$/.test(amount)) return skipped(onSkip, { ...where, reason: "noncanonical_amount" });
  if (!/^[1-9][0-9]{0,19}$/.test(nonce)) return skipped(onSkip, { ...where, reason: "noncanonical_nonce" });
  let requestId, destination;
  try { requestId = hash(values.get("request_id"), "Xitcoin request ID"); }
  catch { return skipped(onSkip, { ...where, reason: "noncanonical_request_id" }); }
  try {
    destination = getAddress(values.get("destination"));
    if (/^0x0{40}$/.test(destination)) throw new Error();
  } catch { return skipped(onSkip, { ...where, reason: "noncanonical_destination" }); }
  return {
    routeId: values.get("route_id"),
    transactionHash: transaction,
    messageIndex: where.messageIndex,
    requestId,
    sender: values.get("sender"),
    destination,
    amount,
    nonce,
  };
}

export function decodeXitcoinOutboundBlock({ transactionHashes, results, height = null, onSkip }) {
  const txResults = results?.txs_results ?? [];
  if (!Array.isArray(txResults) || !Array.isArray(transactionHashes)) {
    throw new Error("invalid Xitcoin block results");
  }
  if (txResults.length !== transactionHashes.length) {
    throw new Error("Xitcoin transaction and result counts disagree");
  }
  const decoded = [];
  txResults.forEach((result, transactionIndex) => {
    if (Number(result.code ?? 0) !== 0) return;
    let fallbackMessageIndex = 0;
    for (const event of result.events ?? []) {
      if (textAttribute(event.type) !== "bridge_outbound_burned") continue;
      const record = outboundEvent(event, transactionHashes[transactionIndex], fallbackMessageIndex, { height, onSkip });
      fallbackMessageIndex += 1; // a skipped event still occupies its message position
      if (record) decoded.push(record);
    }
  });
  return decoded;
}

export function decodeXitcoinOutboundTransaction({ transactionHash, result, height = null, onSkip }) {
  if (Number(result?.tx_result?.code ?? 0) !== 0) return [];
  const decoded = [];
  let fallbackMessageIndex = 0;
  for (const event of result?.tx_result?.events ?? []) {
    if (textAttribute(event.type) !== "bridge_outbound_burned") continue;
    const record = outboundEvent(event, transactionHash, fallbackMessageIndex, { height, onSkip });
    fallbackMessageIndex += 1;
    if (record) decoded.push(record);
  }
  return decoded;
}
