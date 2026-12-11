import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { getAddress } from "ethers";

import { CronosRpcQuorum, RpcInvalid } from "./cronos-rpc.js";
import { VAULT_EVENT_TOPICS, vaultEventOf } from "./vault-abi.js";

// Watches the vault's Runbook events (BRIDGE_VAULT.md) at the finalized
// height every Cronos origin agrees on, so that each one is alerted on once:
// queued governance actions, recovery proposals, vetoes, cancels, pause,
// unpause and resume (critical), and their executions (warning).
//
// The scanned height and the latest events are kept in a small state file
// (the reconciler's own directory): a restart neither misses nor repeats an
// event. Without a state file the scan starts at `startBlock` (for example
// the vault's deployment block) or, if none is given, at the current
// finalized height. At most `maxBlocks` blocks are read per round; a watcher
// further behind catches up over the next rounds and reports how far behind
// it is.

export const VAULT_EVENTS_MAX_BLOCKS = 2_000;
const CHUNK_BLOCKS = 50;
const MAX_QUERIES = 2_000;
const KEEP = 50;

export class VaultEventsError extends Error {
  constructor(code) { super(code); this.name = "VaultEventsError"; this.code = code; }
}

function defaultLoad(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new VaultEventsError("vault_events_state_unreadable");
  }
}

function defaultSave(path, state) {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state)}\n`, { mode: 0o640 });
  renameSync(temporary, path);
}

export function createVaultEventWatcher({ rpc, vault, confirmations, statePath, startBlock = null, maxBlocks = VAULT_EVENTS_MAX_BLOCKS,
  load = defaultLoad, save = defaultSave }) {
  if (!(rpc instanceof CronosRpcQuorum)) throw new Error("a bounded Cronos quorum transport is required");
  const target = getAddress(vault).toLowerCase();
  if (!Number.isSafeInteger(confirmations) || confirmations < 1 || confirmations > 10_000) throw new Error("Cronos confirmations are invalid");
  if (typeof statePath !== "string" || !statePath.startsWith("/")) throw new Error("vault events state path must be absolute");
  if (startBlock !== null && (!Number.isSafeInteger(startBlock) || startBlock < 1)) throw new Error("vault events start block is invalid");
  if (!Number.isSafeInteger(maxBlocks) || maxBlocks < 1 || maxBlocks > VAULT_EVENTS_MAX_BLOCKS) throw new Error("vault events window is invalid");

  async function logsBetween(from, to) {
    const found = [];
    const pending = [];
    for (let start = to; start >= from; start -= CHUNK_BLOCKS) pending.push([Math.max(from, start - CHUNK_BLOCKS + 1), start]);
    let queries = 0;
    while (pending.length) {
      const [start, end] = pending.pop();
      if (++queries > MAX_QUERIES) throw new VaultEventsError("vault_events_too_many");
      let logs;
      try {
        logs = await rpc.logs({ address: target, topics: [VAULT_EVENT_TOPICS], fromBlock: `0x${start.toString(16)}`, toBlock: `0x${end.toString(16)}` });
      } catch (error) {
        if (!(error instanceof RpcInvalid) || start === end) throw error;
        const middle = start + Math.floor((end - start) / 2);
        pending.push([middle + 1, end], [start, middle]);
        continue;
      }
      for (const log of logs) {
        if (log.removed || log.address !== target || log.blockNumber < start || log.blockNumber > end) throw new VaultEventsError("vault_events_invalid_log");
        const event = vaultEventOf(log);
        if (event) found.push(event);
      }
    }
    return found.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
  }

  // Resolves with { events (new this round, in chain order), recent (the
  // latest ones kept), scannedTo, behind } or rejects with a stable code.
  return async function poll() {
    try {
      await rpc.chainId();
      const final = (await rpc.tip()) - confirmations;
      if (final < 1) throw new VaultEventsError("vault_events_unavailable");
      const stored = load(statePath);
      if (stored !== null && (stored?.version !== 1 || stored.vault !== target || !Number.isSafeInteger(stored.scannedTo)
          || !Array.isArray(stored.recent))) throw new VaultEventsError("vault_events_state_invalid");
      let scannedTo = stored ? stored.scannedTo : (startBlock === null ? final : startBlock - 1);
      let recent = stored ? stored.recent : [];
      let events = [];
      if (scannedTo < final) {
        const from = scannedTo + 1;
        const to = Math.min(final, from + maxBlocks - 1);
        const known = new Set(recent.map((item) => item.id));
        events = (await logsBetween(from, to)).filter((item) => !known.has(item.id));
        scannedTo = to;
        recent = [...recent, ...events].slice(-KEEP);
      }
      if (!stored || events.length > 0 || scannedTo !== stored.scannedTo) save(statePath, { version: 1, vault: target, scannedTo, recent });
      return Object.freeze({ events: Object.freeze(events), recent: Object.freeze(recent), scannedTo, behind: Math.max(0, final - scannedTo) });
    } catch (error) {
      if (error instanceof VaultEventsError) throw error;
      throw new VaultEventsError("vault_events_unavailable");
    }
  };
}
