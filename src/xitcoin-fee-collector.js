import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { computeAddress, getAddress } from "ethers";
import { evmAddressToBech32 } from "./address.js";
import { BroadcastLedger } from "./broadcast-ledger.js";
import { SubmissionUnavailable } from "./durable-broadcast.js";
import { createEncryptedKeystoreDigestSigner } from "./secure-keystore.js";
import { validateXitcoinTestnetManifest } from "./submitter-manifest.js";
import { bech32Bytes, sequenceConsumedAt, xitcoinLedgerBinding } from "./xitcoin-submitter.js";
import { XitcoinRpcQuorum } from "./xitcoin-rpc.js";
import { MSG_COLLECT_OUTBOUND_FEES, accountOfPublicKey, assembleSimulationTx, assembleTxRaw,
  buildXitcoinSignDoc, cosmosSignature, encodeCollectOutboundFees, sameSignedContent, signedContent, verifyXitcoinSignature } from "./xitcoin-transaction.js";
import { nodeFetch } from "./node-fetch.js";
import { NETWORK } from "./network-identity.js";

// Daily payout of the matured outbound commissions (pos-chain #130): one
// MsgCollectOutboundFees from the Xitcoin submitter account, at most 100
// commissions per message, to the fee collector in force on the chain.
//
// The account's sequences belong to the submitter's broadcast ledger. The
// collector therefore runs only while it holds the ledger's lease (the
// submitter is stopped around it, see ops/systemd), only when no transfer
// holds bytes at a sequence, and records the sequence it consumed in the
// ledger once the chain shows it consumed. The transaction carries a timeout
// height, so an unconfirmed one is settled for good once that height passes.
// A write-ahead file next to the ledger names the transaction between signing
// and settlement; a later run settles it before anything else.
export const COLLECT_TIMEOUT_BLOCKS = 30;
export const PENDING_FILE = "collect-outbound-fees.json";
const LEASE_MS = 600_000;
const unavailable = (code) => new SubmissionUnavailable(code);
const max = (values) => values.reduce((a, b) => (b > a ? b : a));
const min = (values) => values.reduce((a, b) => (b < a ? b : a));
const HASH = /^0x[0-9a-f]{64}$/;

function readPending(path) {
  if (!existsSync(path)) return null;
  let value;
  try { value = JSON.parse(readFileSync(path, "utf8")); } catch { throw unavailable("collect_pending_unreadable"); }
  if (!value || value.version !== 1 || !Number.isSafeInteger(value.nonce) || value.nonce < 0 || !HASH.test(value.transactionHash)
      || !Number.isSafeInteger(value.timeoutHeight) || value.timeoutHeight < 1
      // Absent only in a file written before signed bytes were kept.
      || (value.signedHex !== undefined && (typeof value.signedHex !== "string" || signedContent(value.signedHex) === null))) throw unavailable("collect_pending_unreadable");
  return value;
}
function writePending(path, value) {
  const temporary = `${path}.${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify({ version: 1, ...value })}\n`, { mode: 0o600, flag: "wx" });
  renameSync(temporary, path);
}

export function createFeeCollector({ manifest, rpc, signer, ledger, pendingPath, now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), pollMs = 3_000, settleMs = 480_000 }) {
  const config = validateXitcoinTestnetManifest(manifest);
  const x = config.xitcoin;
  if (!(rpc instanceof XitcoinRpcQuorum) || !(ledger instanceof BroadcastLedger) || !signer || typeof signer.signDigest !== "function"
      || typeof signer.compressedPublicKey !== "string" || typeof pendingPath !== "string" || !isAbsolute(pendingPath)) {
    throw unavailable("invalid_collector_dependencies");
  }
  const publicKey = signer.compressedPublicKey;
  if (accountOfPublicKey(publicKey) !== x.submitter || evmAddressToBech32(computeAddress(publicKey)) !== x.submitter
      || evmAddressToBech32(signer.signerAddress) !== x.submitter) throw unavailable("submitter_key_mismatch");
  const submitter = x.submitter, chainId = NETWORK.xitcoinChainId;
  const maxGas = BigInt(x.maxGas), maxGasPrice = BigInt(x.maxGasPrice), maxFee = BigInt(x.maxFee);
  const message = encodeCollectOutboundFees({ submitter });

  // Sequence and account number identical on every origin, never another key.
  async function account() {
    const accounts = await rpc.accounts(submitter);
    if (accounts.some((item) => item.publicKey !== null && item.publicKey !== publicKey)) throw unavailable("submitter_key_mismatch");
    if (accounts.some((item) => item.accountNumber !== accounts[0].accountNumber)) return null;
    if (new Set(accounts.map((item) => item.sequence)).size !== 1) return null;
    return accounts[0];
  }

  async function gasPrice() {
    const markets = await rpc.feeMarkets();
    const required = max(markets.map((market) => {
      const base = market.noBaseFee ? 0n : market.baseFee;
      return base > market.minGasPrice ? base : market.minGasPrice;
    }));
    const scale = 100n * 10n ** 18n;
    const price = (required * BigInt(x.feeMultiplierPercent) + scale - 1n) / scale;
    return price < 1n ? 1n : price;
  }

  function signDoc(sequence, number, gasLimit, feeAmount, timeoutHeight) {
    return buildXitcoinSignDoc({ messageBytes: message, publicKey, accountNumber: number, sequence: String(sequence),
      gasLimit: gasLimit.toString(), feeAmount: feeAmount.toString(), chainId, typeUrl: MSG_COLLECT_OUTBOUND_FEES,
      timeoutHeight: String(timeoutHeight) });
  }

  // The transaction of the block that consumed our sequence carrying our exact
  // signed content: our bytes, or the same signed content wrapped again by
  // someone else under another hash (it spends our sequence and pays the same
  // commissions). Null when that block is not found or holds neither.
  async function includedElsewhere(pending, tip) {
    if (pending.signedHex === undefined) return null;
    const height = await sequenceConsumedAt(rpc, submitter, pending.nonce, tip, x.historyBlocks);
    if (height === undefined || height === null) return null;
    const ours = signedContent(pending.signedHex), sequenceEvent = `${submitter}/${pending.nonce}`;
    const block = await rpc.block(height);
    for (const [index, tx] of block.txs.entries()) {
      if (!sameSignedContent(signedContent(tx), ours)) continue;
      const answers = await rpc.txSettled(block.txHashes[index]);
      if (answers.every((answer) => answer.ok && answer.value !== null && answer.value.height === height
          && answer.value.accountSequences.includes(sequenceEvent))) {
        return { outcome: "included", code: answers[0].value.code, height, transactionHash: block.txHashes[index] };
      }
    }
    return null;
  }

  // "included" when every origin returns the transaction with our sequence
  // consumed, or another one carrying our signed content; "dropped" when every origin shows the sequence unused after the
  // timeout height, otherwise null (not settled yet).
  async function settle(pending) {
    const answers = await rpc.txSettled(pending.transactionHash);
    const sequenceEvent = `${submitter}/${pending.nonce}`;
    if (answers.every((answer) => answer.ok && answer.value !== null && answer.value.accountSequences.includes(sequenceEvent))) {
      return { outcome: "included", code: answers[0].value.code, height: answers[0].value.height };
    }
    const current = await account();
    const tip = min((await rpc.chainId()).map((status) => status.height));
    if (current !== null && current.sequence === pending.nonce && tip > pending.timeoutHeight
        && answers.every((answer) => answer.ok && answer.value === null)) return { outcome: "dropped" };
    if (current !== null && current.sequence > pending.nonce) return includedElsewhere(pending, tip);
    return null;
  }

  async function settlePending(lease, pending) {
    const deadline = now() + settleMs;
    for (;;) {
      const result = await settle(pending);
      if (result?.outcome === "included") {
        // A stop between these two writes leaves the file behind with its
        // sequence already recorded: then only the file is left to remove.
        if (ledger.nextNonce() !== pending.nonce + 1) ledger.recordAccountTransaction(lease, pending.nonce);
        rmSync(pendingPath, { force: true });
        return Object.freeze({ action: result.code === 0 ? "collected" : "collect_failed_on_chain",
          transactionHash: result.transactionHash ?? pending.transactionHash,
          height: result.height, ...(result.code === 0 ? {} : { code: "collect_transaction_failed" }) });
      }
      if (result?.outcome === "dropped") {
        rmSync(pendingPath, { force: true });
        return Object.freeze({ action: "dropped", transactionHash: pending.transactionHash });
      }
      if (now() >= deadline) throw unavailable("collect_outcome_unsettled");
      await sleep(pollMs);
    }
  }

  async function collect(lease) {
    await rpc.chainId();
    const pending = readPending(pendingPath);
    if (pending) return settlePending(lease, pending);
    if (ledger.active().some((row) => row.state !== "claimed") || ledger.blocking().length) {
      return Object.freeze({ action: "skipped", code: "transfer_in_progress" });
    }
    const current = await account();
    if (current === null) return Object.freeze({ action: "skipped", code: "account_sequence_unsettled" });
    const expected = ledger.nextNonce();
    if (expected !== null && current.sequence !== expected) throw unavailable("account_sequence_not_owned");
    const price = await gasPrice();
    if (price > maxGasPrice) return Object.freeze({ action: "skipped", code: "gas_price_above_cap" });
    const tip = min((await rpc.chainId()).map((status) => status.height));
    const timeoutHeight = tip + COLLECT_TIMEOUT_BLOCKS;
    const simulation = await rpc.simulateCollectEach(assembleSimulationTx(signDoc(current.sequence, current.accountNumber, maxGas,
      price * maxGas, timeoutHeight)));
    if (simulation.failed) return Object.freeze({ action: "skipped", code: "collect_unavailable" });
    const count = max(simulation.counts);
    if (count === 0) return Object.freeze({ action: "skipped", code: "nothing_to_collect" });
    const gasLimit = (max(simulation.gasUsed) * BigInt(x.gasAdjustmentPercent) + 99n) / 100n + BigInt(x.gasHeadroom);
    if (gasLimit > maxGas) return Object.freeze({ action: "skipped", code: "gas_estimate_above_limit" });
    const feeAmount = gasLimit * price;
    if (feeAmount > maxFee) return Object.freeze({ action: "skipped", code: "fee_above_cap" });
    if (min(await rpc.balances(submitter)) < feeAmount) return Object.freeze({ action: "skipped", code: "submitter_balance_insufficient" });
    const doc = signDoc(current.sequence, current.accountNumber, gasLimit, feeAmount, timeoutHeight);
    let custody;
    try {
      const signature = cosmosSignature(await signer.signDigest(doc.signingDigest), doc.signingDigest, publicKey);
      custody = assembleTxRaw({ ...doc, signature });
      if (!verifyXitcoinSignature({ bodyBytes: doc.bodyBytes, authInfoBytes: doc.authInfoBytes, chainId,
        accountNumber: current.accountNumber, signatureHex: `0x${signature.toString("hex")}`, publicKey })) throw new Error();
    } catch { throw unavailable("submitter_signature_rejected"); }
    const record = { nonce: current.sequence, transactionHash: custody.transactionHash, timeoutHeight, signedHex: custody.signedHex };
    writePending(pendingPath, record);
    await rpc.broadcast(custody.signedHex);
    const settled = await settlePending(lease, record);
    return Object.freeze({ ...settled, count, amount: max(simulation.amounts.map(BigInt)).toString() });
  }

  return Object.freeze({
    async runOnce() {
      let lease;
      try { lease = ledger.acquireLease(randomBytes(16).toString("hex"), { nowMs: now(), ttlMs: LEASE_MS }); }
      catch { throw unavailable("submitter_lease_held"); }
      try { return await collect(lease); } finally {
        try { ledger.releaseLease(lease); } catch { /* Expired or taken over: nothing more to release. */ }
      }
    },
  });
}

export async function buildFeeCollectorRuntime(manifest, { credentialsDirectory, fetchImpl = nodeFetch,
  loadSigner = createEncryptedKeystoreDigestSigner, makeLedger = (path, binding) => new BroadcastLedger(path, binding), ...options } = {}) {
  const config = validateXitcoinTestnetManifest(manifest);
  if (typeof credentialsDirectory !== "string" || !isAbsolute(credentialsDirectory)) throw unavailable("credentials_directory_required");
  const rpc = new XitcoinRpcQuorum({ origins: [...config.xitcoin.origins], allowLoopbackHttp: config.xitcoin.allowLoopbackHttp, fetchImpl });
  await rpc.chainId();
  let signer;
  try {
    signer = await loadSigner({ keystorePath: config.keystorePath, credentialPath: join(credentialsDirectory, "keystore-password"),
      expectedAddress: getAddress(`0x${Buffer.from(bech32Bytes(config.xitcoin.submitter)).toString("hex")}`) });
  } catch { throw unavailable("submitter_key_unavailable"); }
  let ledger;
  try { ledger = makeLedger(config.ledgerPath, xitcoinLedgerBinding(config)); } catch { throw unavailable("submitter_state_unavailable"); }
  try {
    const collector = createFeeCollector({ manifest: config, rpc, signer, ledger, pendingPath: join(dirname(config.ledgerPath), PENDING_FILE),
      ...options });
    return Object.freeze({ manifest: config, runOnce: () => collector.runOnce(), close() { ledger.close(); } });
  } catch (error) {
    try { ledger.close(); } catch { /* Preserve the original failure. */ }
    throw error;
  }
}

