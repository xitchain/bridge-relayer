import { AbiCoder, Interface, getAddress, keccak256 } from "ethers";

import { CronosRpcQuorum, RpcInvalid } from "./cronos-rpc.js";
import { XITCOIN_TESTNET_ROUTE_ID } from "./protocol.js";
import { inFlightFromStore } from "./reconciler.js";
import { RelayStore, openRelayStoreReadOnly } from "./store.js";
import { XitcoinRpcQuorum } from "./xitcoin-rpc.js";
import { nodeFetch } from "./node-fetch.js";

// Read-only chain readers behind ReconciliationSource (src/reconciler.js).
// They hold no key, build no transaction and send nothing. Every value is read
// at one pinned height that every origin serves, and every origin must return
// the identical normalized answer:
//   - Cronos: the vault's locked balance (`availableLiquidity()`, which is
//     `asset.balanceOf(vault)`) at the finalized height `tip - confirmations`
//     (tip = the lowest head across origins), with the block hash agreed by
//     every origin before and after the read and the vault's runtime code
//     checked against the pinned hash at that height;
//   - Xitcoin: the bridge module's `outstanding_amount` and the route's daily
//     usage (`/xitcoin/bridge/v1/outstanding`, `/xitcoin/bridge/v1/daily_usage`)
//     one block below the lowest height any origin reports (CometBFT stores a
//     block before the application commits it, so the reported height may
//     not be queryable yet; commits are final), pinned with
//     `x-cosmos-block-height`, with that block agreed by every origin.
// A missing, failing or invalid origin answer is `unavailable`; different
// valid answers are a `disagreement`; a vault code or route that is not the
// pinned one is an `identity_mismatch`. None of them is evidence of a deficit.
export const RECONCILIATION_READ_FAILURES = Object.freeze(["unavailable", "disagreement", "identity_mismatch"]);

export class ReconciliationReadError extends Error {
  constructor(kind, code) {
    super(`reconciliation read ${kind}`);
    this.name = "ReconciliationReadError";
    this.kind = RECONCILIATION_READ_FAILURES.includes(kind) ? kind : "unavailable";
    this.code = typeof code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : "read_failed";
  }
}

const HASH = /^0x[0-9a-f]{64}$/;
const EMPTY_CODE_HASH = "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470";
const VAULT = new Interface(["function availableLiquidity() view returns (uint256)"]);
const LIQUIDITY = Object.freeze({ data: VAULT.encodeFunctionData("availableLiquidity") });
const stable = (value) => JSON.stringify(value);
const DEPOSITED = new Interface([
  "event Deposited(bytes32 indexed depositId,bytes32 indexed routeId,address indexed depositor,address recipient,uint256 amount,uint256 nonce)",
]).getEvent("Deposited").topicHash;
// Unscanned deposits are summed from the vault's own Deposited logs in small
// block ranges (each answer is bounded to 16 logs by the quorum transport).
// A coordinator further behind than this cannot be accounted for exactly:
// the round is unavailable, never a deficit.
export const UNSCANNED_WINDOW_BLOCKS = 2_000;
const UNSCANNED_CHUNK_BLOCKS = 50;
// Bound on log queries for one round (each halving adds queries).
const UNSCANNED_MAX_QUERIES = 2_000;

function classify(error, chain) {
  if (error instanceof ReconciliationReadError) return error;
  // Both quorum transports name a disagreement `rpc_disagreement`; everything
  // else (transport failure, provider error, invalid response) is unavailable.
  if (error?.code === "rpc_disagreement") return new ReconciliationReadError("disagreement", `${chain}_origin_disagreement`);
  if (error?.code === "unexpected_chain_id" || error?.code === "cronos_mainnet_rejected" || error?.code === "xitcoin_mainnet_rejected") {
    return new ReconciliationReadError("identity_mismatch", `${chain}_chain_mismatch`);
  }
  return new ReconciliationReadError("unavailable", `${chain}_origin_unavailable`);
}

function agreed(values, chain, what) {
  if (!Array.isArray(values) || values.length < 2) throw new ReconciliationReadError("unavailable", `${chain}_origin_unavailable`);
  if (values.some((value) => stable(value) !== stable(values[0]))) {
    throw new ReconciliationReadError("disagreement", `${chain}_${what}_disagreement`);
  }
  return values[0];
}

function uint256(value) {
  if (typeof value !== "string" || !/^0x[0-9a-f]{64}$/.test(value)) throw new ReconciliationReadError("unavailable", "cronos_invalid_balance");
  return BigInt(value);
}

export function createCronosVaultReader({ rpc, vault, vaultCodeHash, confirmations }) {
  if (!(rpc instanceof CronosRpcQuorum)) throw new Error("a bounded Cronos quorum transport is required");
  const target = getAddress(vault);
  if (typeof vaultCodeHash !== "string" || !HASH.test(vaultCodeHash) || vaultCodeHash === EMPTY_CODE_HASH
      || /^0x0{64}$/.test(vaultCodeHash)) throw new Error("vault runtime code hash is invalid");
  if (!Number.isSafeInteger(confirmations) || confirmations < 1 || confirmations > 10_000) throw new Error("Cronos confirmations are invalid");
  return Object.freeze({
    async vaultLocked() {
      try {
        await rpc.chainId();
        const height = (await rpc.tip()) - confirmations;
        if (height < 1) throw new ReconciliationReadError("unavailable", "cronos_history_too_short");
        const block = await rpc.block(height);
        if (keccak256(await rpc.code(target, height)) !== vaultCodeHash) {
          throw new ReconciliationReadError("identity_mismatch", "vault_code_mismatch");
        }
        const amount = uint256(await rpc.call({ to: target, data: LIQUIDITY.data }, height));
        // The finalized block must not have changed while it was being read.
        if ((await rpc.block(height)).hash !== block.hash) throw new ReconciliationReadError("disagreement", "cronos_block_changed");
        return Object.freeze({ amount, height, blockHash: block.hash, blockTime: block.timestamp });
      } catch (error) { throw classify(error, "cronos"); }
    },
    // The vault's deposits in blocks [from, to] ({ depositId, amount }), every
    // origin agreeing. A range whose answer exceeds the transport's bound (16
    // logs) is halved, down to one block, so many deposits never blind it.
    async depositsBetween(from, to) {
      try {
        if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < from) throw new ReconciliationReadError("unavailable", "cronos_invalid_range");
        if (to - from + 1 > UNSCANNED_WINDOW_BLOCKS) throw new ReconciliationReadError("unavailable", "coordinator_scan_lagging");
        const deposits = [];
        const pending = [];
        for (let start = to; start >= from; start -= UNSCANNED_CHUNK_BLOCKS) pending.push([Math.max(from, start - UNSCANNED_CHUNK_BLOCKS + 1), start]);
        let queries = 0;
        while (pending.length) {
          const [start, end] = pending.pop();
          if (++queries > UNSCANNED_MAX_QUERIES) throw new ReconciliationReadError("unavailable", "cronos_too_many_deposits");
          let logs;
          try {
            logs = await rpc.logs({ address: target, topics: [DEPOSITED], fromBlock: `0x${start.toString(16)}`, toBlock: `0x${end.toString(16)}` });
          } catch (error) {
            if (!(error instanceof RpcInvalid) || start === end) throw error;
            const middle = start + Math.floor((end - start) / 2);
            pending.push([middle + 1, end], [start, middle]);
            continue;
          }
          for (const log of logs) {
            if (log.removed || log.address !== target.toLowerCase() || log.topics[0] !== DEPOSITED || log.topics.length !== 4) {
              throw new ReconciliationReadError("unavailable", "cronos_invalid_deposit_log");
            }
            const [, value] = AbiCoder.defaultAbiCoder().decode(["address", "uint256", "uint256"], log.data);
            deposits.push(Object.freeze({ depositId: log.topics[1], amount: value }));
          }
        }
        return Object.freeze(deposits);
      } catch (error) { throw classify(error, "cronos"); }
    },
  });
}

export function createXitcoinBridgeReader({ rpc, routeId = XITCOIN_TESTNET_ROUTE_ID }) {
  if (!(rpc instanceof XitcoinRpcQuorum)) throw new Error("a bounded Xitcoin quorum transport is required");
  if (routeId !== XITCOIN_TESTNET_ROUTE_ID) throw new Error("Xitcoin route is not the pinned testnet route");
  return Object.freeze({
    async chainOutstanding() {
      try {
        const height = Math.min(...(await rpc.chainId()).map((status) => status.height)) - 1;
        if (!Number.isSafeInteger(height) || height < 1) throw new ReconciliationReadError("unavailable", "xitcoin_history_too_short");
        const block = await rpc.block(height);
        const outstanding = agreed(await rpc.outstandings(height), "xitcoin", "outstanding");
        const usage = agreed(await rpc.dailyUsages(height), "xitcoin", "daily_usage");
        if (outstanding.routeId !== routeId || usage.routeId !== routeId) throw new ReconciliationReadError("identity_mismatch", "xitcoin_route_mismatch");
        if (usage.blockTime !== block.time) throw new ReconciliationReadError("unavailable", "xitcoin_inconsistent_height");
        return Object.freeze({
          amount: BigInt(outstanding.outstandingAmount), height, blockHash: block.hash, blockTime: block.time,
          maxOutstandingAmount: outstanding.maxOutstandingAmount,
          dailyUsage: Object.freeze({ utcDay: usage.utcDay, usedAmount: usage.usedAmount, dailyLimit: usage.dailyLimit,
            remainingAmount: usage.remainingAmount }),
        });
      } catch (error) { throw classify(error, "xitcoin"); }
    },
  });
}

// A complete ReconciliationSource: the two chain readers above and the owed
// totals of the coordinator store (a RelayStore, or `openStore` returning a
// read-only view that is opened and closed for each round). Deposits above
// the coordinator's Cronos checkpoint, up to the height the vault was read
// at, are read from the vault's logs. Without a checkpoint nothing was
// scanned yet and none are counted (any such deposit shows as surplus).
export function createChainReconciliationSource({ cronos, xitcoin, store, openStore }) {
  if (!cronos || typeof cronos.vaultLocked !== "function" || !xitcoin || typeof xitcoin.chainOutstanding !== "function") {
    throw new Error("Cronos and Xitcoin readers are required");
  }
  if (!(store instanceof RelayStore) && typeof openStore !== "function") throw new Error("the coordinator store is required");
  return Object.freeze({
    vaultLocked: () => cronos.vaultLocked(),
    chainOutstanding: () => xitcoin.chainOutstanding(),
    async inFlight({ cronosHeight = null } = {}) {
      let view;
      let reading = false;
      try {
        try {
          view = store ?? openStore();
          // Every store read of the round (rows, checkpoint, known deposits)
          // comes from one read transaction: one snapshot of the coordinator.
          view.database.exec("BEGIN");
          reading = true;
          const pending = inFlightFromStore(view, { cronosHeight });
          let unscannedDeposits = 0n;
          if (cronosHeight !== null && pending.cronosCheckpoint !== null && pending.cronosCheckpoint < cronosHeight) {
            if (typeof cronos.depositsBetween !== "function") throw new ReconciliationReadError("unavailable", "coordinator_scan_lagging");
            // A deposit the store holds (any live state) is counted there,
            // never twice, whatever the checkpoint says. A reorged row is not
            // counted by the store: if its deposit reappears on the vault, it
            // is counted here, once.
            const known = view.database.prepare("SELECT 1 FROM transfers WHERE source_chain = 'cronos' AND source_ref = ? AND state <> 'reorged'");
            const seen = new Set();
            for (const deposit of await cronos.depositsBetween(pending.cronosCheckpoint + 1, cronosHeight)) {
              const key = String(deposit.depositId).toLowerCase().replace(/^0x/, "");
              if (seen.has(key)) throw new ReconciliationReadError("unavailable", "cronos_duplicate_deposit");
              seen.add(key);
              if (!known.get(key)) unscannedDeposits += BigInt(deposit.amount);
            }
          }
          view.database.exec("COMMIT");
          reading = false;
          // A stopped coordinator's store read as immutable: discard the
          // reading if the file changed or the coordinator started meanwhile.
          if (typeof view.consistent === "function" && !view.consistent()) throw new ReconciliationReadError("unavailable", "relay_store_changed");
          return Object.freeze({ ...pending, unscannedDeposits });
        } catch (error) {
          throw error instanceof ReconciliationReadError ? error : new ReconciliationReadError("unavailable", "relay_store_unavailable");
        }
      } finally {
        if (reading) try { view.database.exec("ROLLBACK"); } catch { /* Read transaction. */ }
        if (!store) try { view?.close(); } catch { /* Read-only view. */ }
      }
    },
  });
}

// Builds both readers on the bounded quorum transports from independent
// origins (at least two per chain; Xitcoin origins pair one operator's
// CometBFT RPC with its REST API).
export function connectReconciliationSource({ cronosRpcUrls, xitcoinOrigins, vault, vaultCodeHash, confirmations, routeId,
  store, storePath, allowLoopbackHttp = false, fetchImpl = nodeFetch }) {
  return createChainReconciliationSource({
    cronos: createCronosVaultReader({ rpc: new CronosRpcQuorum({ urls: cronosRpcUrls, allowLoopbackHttp, fetchImpl }),
      vault, vaultCodeHash, confirmations }),
    xitcoin: createXitcoinBridgeReader({ rpc: new XitcoinRpcQuorum({ origins: xitcoinOrigins, allowLoopbackHttp, fetchImpl }), routeId }),
    store,
    openStore: store ? undefined : () => openRelayStoreReadOnly(storePath),
  });
}
