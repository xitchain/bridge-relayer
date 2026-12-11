#!/usr/bin/env node
// Operator tool for the coordinator's RelayStore. It never signs or sends.
// Every command reads the store path (and, for --unmintable, the destination
// origins) from the coordinator's own root-owned configuration.
//   list-failed   --config <coordinator.json>
//       every failed transfer with its refund state: refunded, owed (counted
//       as refund pending by the reconciler) or unreviewed
//   review-failed --config <coordinator.json> --source-chain cronos|xitcoin --source-ref <ref>
//       a failed transfer that is still owed (not refunded yet)
//   record-refund --config <coordinator.json> --source-chain cronos|xitcoin --source-ref <ref> --refund-tx 0x<hash>
//       the final refund transaction of a failed transfer; for a Cronos
//       deposit, only once every Cronos origin shows that transaction final
//       and successful with the vault's Released(refundBurnId(depositId),
//       depositor, amount) log. One transaction may refund several deposits;
//       one log refunds one.
//   record-refund ... --unmintable --signer-journals-closed
//       the refund of an approved or submitted deposit that can never mint
//       (for example one its submitter rejected): allowed only after every
//       signer closed it in its journal (operator statement) and only when the
//       destination proves its approval expired and unused at a final height.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { createApprovalRetirementVerifier, retirementEvidence } from "./approval-retirement.js";
import { createRefundVerifier } from "./refund-verifier.js";
import { loadCoordinatorConfig } from "./coordinator-bootstrap.js";
import { CronosRpcQuorum } from "./cronos-rpc.js";
import { RelayStore } from "./store.js";
import { XitcoinRpcQuorum } from "./xitcoin-rpc.js";

const USAGE = "usage: relay-store-cli list-failed|review-failed|record-refund --config /etc/xitcoin-bridge/coordinator.json "
  + "[--source-chain cronos|xitcoin --source-ref <ref>] [--refund-tx 0x<hash> [--unmintable --signer-journals-closed]]\n";
const VALUED = new Set(["--config", "--source-chain", "--source-ref", "--refund-tx"]);
const FLAGS = new Set(["--unmintable", "--signer-journals-closed"]);

function parse(args) {
  const [action, ...rest] = args;
  const values = new Map();
  for (let index = 0; index < rest.length; index += 1) {
    const name = rest[index];
    if (values.has(name)) throw new Error("usage");
    if (FLAGS.has(name)) { values.set(name, true); continue; }
    if (!VALUED.has(name) || typeof rest[index + 1] !== "string") throw new Error("usage");
    values.set(name, rest[index += 1]);
  }
  const names = [...values.keys()].sort().join(" ");
  const target = "--config --source-chain --source-ref";
  const allowed = {
    "list-failed": ["--config"],
    "review-failed": [target],
    "record-refund": [`${target} --refund-tx`, `${target} --refund-tx --signer-journals-closed --unmintable`],
  }[action];
  if (!allowed || !allowed.map((item) => item.split(" ").sort().join(" ")).includes(names)) throw new Error("usage");
  if (values.has("--source-chain") && !["cronos", "xitcoin"].includes(values.get("--source-chain"))) throw new Error("usage");
  const ref = String(values.get("--source-ref") ?? "").toLowerCase();
  if (values.has("--source-ref") && !/^(0x)?[0-9a-f]{64}$/.test(ref)) throw new Error("usage");
  // Cronos rows are keyed without 0x, Xitcoin rows with it (coordinator.js).
  const sourceRef = values.get("--source-chain") === "cronos" ? ref.replace(/^0x/, "") : (ref.startsWith("0x") ? ref : `0x${ref}`);
  return { action, values, sourceChain: values.get("--source-chain"), sourceRef };
}

function defaultVerifier(config) {
  return createApprovalRetirementVerifier({
    cronos: new CronosRpcQuorum({ urls: config.cronos.rpcUrls }),
    xitcoin: new XitcoinRpcQuorum({ origins: config.xitcoin.rpcUrls.map((rpcUrl, index) => ({ rpcUrl, restUrl: config.xitcoin.restUrls[index] })),
      allowLoopbackHttp: config.xitcoin.allowLoopbackHttp }),
    cronosVault: config.policy.cronosVault, cronosChainId: config.policy.cronosChainId, cronosConfirmations: config.cronos.confirmations });
}

function defaultRefundVerifier(config) {
  return createRefundVerifier({ cronos: new CronosRpcQuorum({ urls: config.cronos.rpcUrls }), cronosVault: config.policy.cronosVault,
    cronosConfirmations: config.cronos.confirmations });
}

// A Cronos deposit's refund is recorded only with the vault log that paid it.
async function refundEvidence(store, sourceChain, sourceRef, refundRef, makeRefundVerifier, config) {
  if (sourceChain !== "cronos") return null;
  const current = store.get(sourceChain, sourceRef);
  if (!current) throw new Error("not refundable");
  const payload = JSON.parse(current.payload);
  return makeRefundVerifier(config)({ refundRef, depositId: payload.depositId ?? `0x${current.source_ref}`, depositor: payload.depositor,
    amount: String(payload.amount) });
}

const row = (item) => ({ sourceChain: item.source_chain, sourceRef: item.source_ref, state: item.state, error: item.error,
  refundRef: item.refund_ref, refundReview: item.refund_review });

export async function runRelayStoreCli(args, { stdout = process.stdout, stderr = process.stderr, loadConfig = loadCoordinatorConfig,
  open = (path) => new RelayStore(path), makeVerifier = defaultVerifier, makeRefundVerifier = defaultRefundVerifier, nowUnix = () => Math.floor(Date.now() / 1000) } = {}) {
  let store;
  try {
    const { action, values, sourceChain, sourceRef } = parse(args);
    const config = await loadConfig(values.get("--config"));
    store = open(config.statePath);
    if (action === "list-failed") {
      for (const item of store.failedTransfers()) {
        let refused = false;
        try { refused = typeof JSON.parse(item.error ?? "")?.refused === "string"; } catch { /* Free text. */ }
        const status = item.refund_ref ? "refunded" : (item.refund_review === "owed" || refused ? "owed" : "unreviewed");
        stdout.write(`${JSON.stringify({ sourceChain: item.source_chain, sourceRef: item.source_ref, amount: JSON.parse(item.payload).amount,
          status, error: item.error, refundRef: item.refund_ref })}\n`);
      }
      return 0;
    }
    if (action === "review-failed") {
      stdout.write(`${JSON.stringify(row(store.reviewFailedAsOwed(sourceChain, sourceRef)))}\n`);
      return 0;
    }
    const refundRef = values.get("--refund-tx");
    if (!values.has("--unmintable")) {
      const evidence = await refundEvidence(store, sourceChain, sourceRef, refundRef, makeRefundVerifier, config);
      stdout.write(`${JSON.stringify(row(store.recordRefund(sourceChain, sourceRef, refundRef, evidence)))}\n`);
      return 0;
    }
    // Unmintable deposit: the persisted approval must be past its deadline and
    // the destination must show it dead and its replay key unused.
    const current = store.get(sourceChain, sourceRef);
    const request = store.approvalRequest(sourceChain, sourceRef);
    if (sourceChain !== "cronos" || !current || !["approved", "submitted"].includes(current.state) || !request
        || current.reissue_requested !== null || request.deadlineUnix >= nowUnix()) throw new Error("not refundable");
    retirementEvidence(await makeVerifier(config)({ request, previousDeadlineUnix: request.deadlineUnix }), request.deadlineUnix);
    const evidence = await refundEvidence(store, sourceChain, sourceRef, refundRef, makeRefundVerifier, config);
    stdout.write(`${JSON.stringify(row(store.refundUnmintable(sourceChain, sourceRef, { refundRef, digest: request.digest, reason: "not_mintable", evidence })))}\n`);
    return 0;
  } catch {
    stderr.write(USAGE);
    return 1;
  } finally {
    store?.close();
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runRelayStoreCli(process.argv.slice(2));
}
