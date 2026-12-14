import { BoundedJsonRpcClient, TransportError, independentEndpoints } from "./bounded-transport.js";
import { CronosRpcQuorum, RpcInvalid, normalizeBlock, normalizeLog, safeQuantity } from "./cronos-rpc.js";
import { nodeFetch } from "./node-fetch.js";
import { NETWORK } from "./network-identity.js";

// Read-only Cronos providers for CronosFinalizedWatcher over the bounded
// JSON-RPC transport: one per independent origin, exposing only the three reads
// the watcher performs, each answer normalized to the exact fields it uses.
// Removed (reorganized) logs are never returned as events.
const hex = (number) => {
  if (!Number.isSafeInteger(number) || number < 0) throw new RpcInvalid();
  return `0x${number.toString(16)}`;
};

// An answer that is too large for this transport, or that the provider refuses
// for its size, must not stop the scan for good on the same range: the range is
// halved until it fits. A failure on a single block is never hidden.
const MAX_LOGS = 10_000;
const MAX_LOG_QUERIES = 256;
const DIVISIBLE = new Set(["response_too_large", "invalid_json_shape", "rpc_error"]);
const divisible = (error) => error instanceof RpcInvalid || (error instanceof TransportError && DIVISIBLE.has(error.code));

export function boundedCronosProviders({ urls, allowLoopbackHttp = false, timeoutMs = 10_000, maxBytes = 2 * 1024 * 1024,
  fetchImpl = nodeFetch }) {
  return Object.freeze(independentEndpoints(urls, { allowLoopbackHttp }).map((url) => {
    const client = new BoundedJsonRpcClient({ url: url.href, allowLoopbackHttp, timeoutMs, maxBytes, fetchImpl });
    return Object.freeze({
      async getBlockNumber() { return safeQuantity(await client.call("eth_blockNumber", [])); },
      async getBlock(height) {
        const value = await client.call("eth_getBlockByNumber", [hex(height), false]);
        if (value === null) return null;
        const block = normalizeBlock(value);
        if (block.number !== height) throw new RpcInvalid();
        return block;
      },
      async getLogs({ address, topics, fromBlock, toBlock }) {
        const found = [];
        const pending = [[fromBlock, toBlock]];
        for (let queries = 1; pending.length; queries += 1) {
          const [from, to] = pending.pop();
          try {
            const value = await client.call("eth_getLogs", [{ address, topics, fromBlock: hex(from), toBlock: hex(to) }]);
            if (!Array.isArray(value) || value.length > MAX_LOGS) throw new RpcInvalid();
            const logs = value.map(normalizeLog);
            if (logs.some((log) => log.removed || log.blockNumber < from || log.blockNumber > to)) throw new RpcInvalid();
            found.push(...logs);
          } catch (error) {
            if (from >= to || queries >= MAX_LOG_QUERIES || !divisible(error)) throw error;
            const middle = from + Math.floor((to - from) / 2);
            pending.push([middle + 1, to], [from, middle]); // the lower half is read first: chain order is kept
          }
        }
        return found;
      },
    });
  }));
}

// The signer's and coordinator's watcher providers: every origin must first
// answer eth_chainId with the pinned testnet chain (CronosRpcQuorum.chainId,
// mainnet rejected), then every read goes through the bounded transport.
export async function connectBoundedCronosProviders({ urls, chainId, allowLoopbackHttp = false, timeoutMs = 10_000,
  maxBytes = 2 * 1024 * 1024, fetchImpl = nodeFetch }) {
  if (BigInt(chainId ?? 0) !== NETWORK.cronosChainIdBig) throw new Error("unexpected Cronos chain ID");
  await new CronosRpcQuorum({ urls, allowLoopbackHttp, timeoutMs, maxBytes, fetchImpl }).chainId();
  return [...boundedCronosProviders({ urls, allowLoopbackHttp, timeoutMs, maxBytes, fetchImpl })];
}
