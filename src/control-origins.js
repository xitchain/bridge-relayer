import { readFile } from "node:fs/promises";

import { NETWORK } from "./network-identity.js";

// Command-line options and live reads shared by the bridge control tools.
// Every value is read from at least two origins, which must agree.

const MAX_RESPONSE_BYTES = 1_048_576;

export function options(args, usage) {
  const result = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!key?.startsWith("--") || value === undefined) throw new Error(usage);
    (result[key.slice(2)] ??= []).push(value);
  }
  return result;
}

export function one(values, label) {
  if (!values || values.length !== 1) throw new Error(`exactly one --${label} is required`);
  return values[0];
}

export function hours(values, label, fallback, maximum) {
  const value = Number(values?.[0] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > maximum) throw new Error(`--${label} must be 1 to ${maximum}`);
  return value;
}

export function origins(values, label) {
  if (!values || values.length < 2) throw new Error(`at least two --${label} origins are required`);
  for (const value of values) {
    const url = new URL(value);
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new Error(`--${label} must be https or loopback http`);
  }
  return values;
}

async function boundedJson(response, label) {
  if (!response.ok) throw new Error(`${label} answered HTTP ${response.status}`);
  const body = await response.text();
  if (Buffer.byteLength(body) > MAX_RESPONSE_BYTES) throw new Error(`${label} answer is too large`);
  return JSON.parse(body);
}

async function agreed(values, message) {
  const answers = await Promise.all(values);
  const first = JSON.stringify(answers[0]);
  if (answers.some((answer) => JSON.stringify(answer) !== first)) throw new Error(message);
  return answers[0];
}

export function readRoute(restUrls) {
  return agreed(restUrls.map(async (base) => {
    const url = new URL(`/xitcoin/bridge/v1/routes/${NETWORK.routeId}`, base);
    const body = await boundedJson(await fetch(url, { signal: AbortSignal.timeout(15_000) }), "Xitcoin REST");
    const route = body.route;
    if (!route || route.route_id !== NETWORK.routeId) throw new Error("Xitcoin REST returned another route");
    return {
      route_id: route.route_id,
      bridge_signers: route.bridge_signers,
      guardian: route.guardian,
      max_transfer_amount: route.max_transfer_amount,
      daily_limit: route.daily_limit,
      max_outstanding_amount: route.max_outstanding_amount,
      enabled: route.enabled,
      source_chain_id: route.source_chain_id,
      paused: route.paused,
      signer_set_version: route.signer_set_version,
      control_nonce: route.control_nonce,
    };
  }), "Xitcoin origins disagree on the route");
}

// The route configuration of a live route, without its state.
export function routeConfigOf(route) {
  return {
    route_id: route.route_id,
    bridge_signers: route.bridge_signers,
    guardian: route.guardian,
    max_transfer_amount: route.max_transfer_amount,
    daily_limit: route.daily_limit,
    max_outstanding_amount: route.max_outstanding_amount,
    enabled: route.enabled,
    source_chain_id: route.source_chain_id,
  };
}

export async function cronosRpc(url, method, params) {
  const body = await boundedJson(await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(15_000),
  }), "Cronos RPC");
  if (body.error) throw new Error(`Cronos RPC error ${body.error.code}`);
  return body.result;
}

// Reads the vault on every origin. `read` receives `call(name)`, which decodes
// a view function of `abi`, and returns a JSON-serializable value.
export function readVault(rpcUrls, vault, abi, read) {
  return agreed(rpcUrls.map(async (url) => {
    const chainId = BigInt(await cronosRpc(url, "eth_chainId", []));
    if (chainId !== NETWORK.cronosChainIdBig) throw new Error("Cronos RPC is on another chain");
    return read(async (name) => abi.decodeFunctionResult(name, await cronosRpc(url, "eth_call", [{ to: vault, data: abi.encodeFunctionData(name, []) }, "latest"])));
  }), "Cronos origins disagree on the vault");
}

export async function readJson(path, label) {
  const body = await readFile(path, "utf8");
  if (Buffer.byteLength(body) > MAX_RESPONSE_BYTES) throw new Error(`${label} is too large`);
  return JSON.parse(body);
}
