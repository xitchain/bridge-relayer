#!/usr/bin/env node
// Operator tool for the coordinator's RelayStore. It never signs or sends.
//   record-refund --store <relay.sqlite> --source-chain cronos|xitcoin --source-ref <ref> --refund-tx 0x<hash>
// Records the reviewed refund of a failed transfer (OPERATIONS.md), after
// which the reconciler no longer counts it as owed. Run it as the
// coordinator's identity while the refund transaction is final.
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

import { RelayStore } from "./store.js";

const USAGE = "usage: relay-store-cli record-refund --store /absolute/relay.sqlite --source-chain cronos|xitcoin --source-ref <ref> --refund-tx 0x<hash>\n";

export function runRelayStoreCli(args, { stdout = process.stdout, stderr = process.stderr, open = (path) => new RelayStore(path) } = {}) {
  let store;
  try {
    const [action, ...rest] = args;
    const values = new Map();
    for (let index = 0; index < rest.length; index += 2) {
      const [name, value] = [rest[index], rest[index + 1]];
      if (!["--store", "--source-chain", "--source-ref", "--refund-tx"].includes(name) || values.has(name) || typeof value !== "string") throw new Error("usage");
      values.set(name, value);
    }
    const sourceChain = values.get("--source-chain");
    const sourceRef = String(values.get("--source-ref") ?? "").toLowerCase();
    if (action !== "record-refund" || values.size !== 4 || !isAbsolute(values.get("--store")) || !["cronos", "xitcoin"].includes(sourceChain)
        || !/^(0x)?[0-9a-f]{64}$/.test(sourceRef)) throw new Error("usage");
    store = open(values.get("--store"));
    // Cronos rows are keyed without 0x, Xitcoin rows with it (coordinator.js).
    const key = sourceChain === "cronos" ? sourceRef.replace(/^0x/, "") : (sourceRef.startsWith("0x") ? sourceRef : `0x${sourceRef}`);
    const row = store.recordRefund(sourceChain, key, values.get("--refund-tx"));
    stdout.write(`${JSON.stringify({ sourceChain, sourceRef: row.source_ref, state: row.state, error: row.error, refundRef: row.refund_ref })}\n`);
    return 0;
  } catch {
    stderr.write(USAGE);
    return 1;
  } finally {
    store?.close();
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runRelayStoreCli(process.argv.slice(2));
}
