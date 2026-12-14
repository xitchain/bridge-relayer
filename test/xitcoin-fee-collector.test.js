// Daily MsgCollectOutboundFees from the Xitcoin submitter account against the
// deterministic origin model: sequence ownership through the broadcast
// ledger, the write-ahead file, settlement by inclusion or timeout height.
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeAddress } from "ethers";
import { BroadcastLedger } from "../src/broadcast-ledger.js";
import { TESTNET_ROUTE_ID } from "../src/preflight.js";
import { XITCOIN_TESTNET_ROUTE_ID } from "../src/protocol.js";
import { validateXitcoinTestnetManifest } from "../src/submitter-manifest.js";
import { COLLECT_TIMEOUT_BLOCKS, PENDING_FILE, createFeeCollector } from "../src/xitcoin-fee-collector.js";
import { xitcoinLedgerBinding } from "../src/xitcoin-submitter.js";
import { XitcoinRpcQuorum } from "../src/xitcoin-rpc.js";
import { MSG_COLLECT_OUTBOUND_FEES, MSG_SUBMIT_ATTESTATION, XITCOIN_CHAIN_SCHEMA_COMMIT, buildXitcoinSignDoc, decodeSimulateCollect,
  encodeCollectOutboundFees, signedContent } from "../src/xitcoin-transaction.js";
import { journalOptions } from "./journal-fixture.js";
import { signers } from "./fixtures/destination.js";
import { SUBMITTER, SUBMITTER_KEY, xitcoinModel } from "./fixtures/xitcoin-model.js";

const FEES = { count: 3, amount: "3000000000000000000" };

function manifest(model) {
  return validateXitcoinTestnetManifest({ version: 1, mode: "testnet", destination: "xitcoin", releaseCommit: "a".repeat(40),
    routeId: XITCOIN_TESTNET_ROUTE_ID, cronosChainId: 338, xitcoinChainId: "xitcoin-testnet-pq-1",
    relayStorePath: "/var/lib/xitcoin-bridge/coordinator/relay.sqlite", ledgerPath: "/var/lib/xitcoin-bridge/submitter-xitcoin/ledger.sqlite",
    keystorePath: "/var/lib/xitcoin-bridge/submitter-xitcoin-keystore/keystore.json", cycleIntervalMs: 5_000,
    xitcoin: { origins: model.urls, allowLoopbackHttp: false, chainSchemaCommit: XITCOIN_CHAIN_SCHEMA_COMMIT, signerSetVersion: "1",
      authorizedSigners: [...signers], submitter: SUBMITTER, confirmations: 2, historyBlocks: 1_000, maxAmount: (10n ** 21n).toString(),
      maxGas: "600000", gasAdjustmentPercent: 130, gasHeadroom: 30_000, feeMultiplierPercent: 200, maxGasPrice: "100000000000",
      maxFee: "60000000000000000", minDeadlineMarginSeconds: 60, maxResendIntervalSeconds: 3_600, stalledAlertSeconds: 86_400 },
    cronos: { rpcUrls: ["https://cronos-a.example", "https://cronos-b.example"], allowLoopbackHttp: false,
      vault: "0x1c94273C0b199b139D82da3786C9eCbE189D5919", cronosRouteId: TESTNET_ROUTE_ID, confirmations: 12 } });
}

// `onSleep(model, broadcasts)` runs at each poll, as the chain moving on.
function fixture(run, { onSleep = () => {}, settleMs = 60_000 } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "collector-test-"));
  const model = xitcoinModel({ origins: 2 });
  model.state.simulation = { code: 0, gasUsed: 90_000n, collect: { ...FEES } };
  const config = manifest(model);
  const ledger = new BroadcastLedger(join(directory, "ledger.sqlite"), xitcoinLedgerBinding(config), journalOptions("xitcoin"));
  const rpc = new XitcoinRpcQuorum({ origins: model.urls, fetchImpl: model.fetchImpl, timeoutMs: 1_000 });
  const signer = { signerAddress: computeAddress(SUBMITTER_KEY.publicKey), compressedPublicKey: SUBMITTER_KEY.compressedPublicKey,
    signDigest: async (digest) => SUBMITTER_KEY.sign(digest).serialized };
  let clock = 1_000_000;
  const pendingPath = join(directory, PENDING_FILE);
  const collector = createFeeCollector({ manifest: config, rpc, signer, ledger, pendingPath, now: () => clock, pollMs: 3_000, settleMs,
    sleep: async (ms) => { clock += ms; onSleep(model); } });
  return Promise.resolve().then(() => run({ model, ledger, collector, pendingPath, directory }))
    .finally(() => { ledger.close(); rmSync(directory, { recursive: true, force: true }); });
}

// The model includes the first broadcast transaction at the next poll.
function includeFirstBroadcast(model, { code = 0 } = {}) {
  if (!model.state.broadcasts.length || model.state.account.sequence !== 0) return;
  model.commit(model.state.broadcasts[0], { code, accSeq: [`${SUBMITTER}/0`] });
  model.state.account.sequence = 1;
  model.state.height += 1;
}

// A transaction the chain included at height 150 with our sequence, whose hash
// is not the one we broadcast.
function commitForeign(model, txHex) {
  model.commit(txHex, { height: 150, accSeq: [`${SUBMITTER}/0`] });
  model.state.account.sequence = 1;
  model.state.account.sequenceAt = (height) => (height >= 150 ? 1 : 0);
  model.state.height = 200;
  return { txHash: `0x${createHash("sha256").update(Buffer.from(txHex.slice(2), "hex")).digest("hex")}` };
}

test("pays the matured commissions once, records the consumed sequence and leaves no file", async () => {
  await fixture(async ({ model, ledger, collector, pendingPath }) => {
    const result = await collector.runOnce();
    assert.deepEqual({ ...result }, { action: "collected", transactionHash: result.transactionHash, height: 100, count: 3,
      amount: FEES.amount });
    assert.equal(ledger.nextNonce(), 1);
    assert.equal(existsSync(pendingPath), false);
    // Identical bytes to every origin; one MsgCollectOutboundFees with a timeout height.
    assert.equal(model.state.broadcasts.length, 2);
    assert.equal(model.state.broadcasts[0], model.state.broadcasts[1]);
    const body = Buffer.from(signedContent(model.state.broadcasts[0]).bodyHex.slice(2), "hex");
    assert.ok(body.includes(Buffer.from(MSG_COLLECT_OUTBOUND_FEES)));
    assert.ok(body.includes(Buffer.from(SUBMITTER)));
    assert.equal(100 + COLLECT_TIMEOUT_BLOCKS, 130);
    assert.ok(body.subarray(-3).equals(Buffer.from([0x18, 0x82, 0x01]))); // timeout_height = 130
    // The lease is released for the submitter.
    assert.doesNotThrow(() => ledger.acquireLease("f".repeat(32), { nowMs: Date.now(), ttlMs: 1_000 }));
  }, { onSleep: (model) => includeFirstBroadcast(model) });
});

test("sends nothing when nothing has matured, before the upgrade, or above the fee caps", async () => {
  for (const [patch, code] of [[{ collect: { count: 0, amount: "0" } }, "nothing_to_collect"], [{ code: 18 }, "collect_unavailable"],
    [{ gasUsed: 600_000n }, "gas_estimate_above_limit"]]) {
    await fixture(async ({ model, ledger, collector, pendingPath }) => {
      Object.assign(model.state.simulation, patch);
      assert.deepEqual(await collector.runOnce(), { action: "skipped", code });
      assert.deepEqual(model.state.broadcasts, []);
      assert.equal(ledger.nextNonce(), null);
      assert.equal(existsSync(pendingPath), false);
    });
  }
  await fixture(async ({ model, collector }) => {
    model.state.balance = 1n;
    assert.deepEqual(await collector.runOnce(), { action: "skipped", code: "submitter_balance_insufficient" });
    assert.deepEqual(model.state.broadcasts, []);
  });
});

test("a sequence the ledger does not expect stops; a lease held by the submitter stops", async () => {
  await fixture(async ({ model, ledger, collector }) => {
    const lease = ledger.acquireLease("a".repeat(32), { nowMs: Date.now(), ttlMs: 1_000 });
    ledger.recordAccountTransaction(lease, 0);
    ledger.releaseLease(lease);
    model.state.account.sequence = 4;
    await assert.rejects(collector.runOnce(), { code: "account_sequence_not_owned" });
    assert.deepEqual(model.state.broadcasts, []);
  });
  await fixture(async ({ model, ledger, collector }) => {
    ledger.acquireLease("b".repeat(32), { nowMs: Date.now(), ttlMs: 600_000 });
    await assert.rejects(collector.runOnce(), { code: "submitter_lease_held" });
    assert.deepEqual(model.state.broadcasts, []);
  });
});

test("a transaction never included is settled as dropped after its timeout height; the sequence stays the ledger's", async () => {
  await fixture(async ({ ledger, collector, pendingPath }) => {
    const result = await collector.runOnce();
    assert.equal(result.action, "dropped");
    assert.equal(ledger.nextNonce(), null);
    assert.equal(existsSync(pendingPath), false);
  }, { onSleep: (model) => { model.state.height += 10; } });
});

test("an unsettled payout keeps its file, and the next run settles it before sending anything", async () => {
  await fixture(async ({ model, ledger, collector, pendingPath }) => {
    await assert.rejects(collector.runOnce(), { code: "collect_outcome_unsettled" });
    const pending = JSON.parse(readFileSync(pendingPath, "utf8"));
    assert.deepEqual(Object.keys(pending), ["version", "nonce", "transactionHash", "timeoutHeight", "signedHex"]);
    assert.equal(pending.signedHex, model.state.broadcasts[0]);
    assert.equal(pending.nonce, 0);
    // Included later; the next run records it and broadcasts nothing new.
    includeFirstBroadcast(model);
    const sent = model.state.broadcasts.length;
    const result = await collector.runOnce();
    assert.equal(result.action, "collected");
    assert.equal(result.transactionHash, pending.transactionHash);
    assert.equal(model.state.broadcasts.length, sent);
    assert.equal(ledger.nextNonce(), 1);
    assert.equal(existsSync(pendingPath), false);
  }, { settleMs: 6_000 });
});

// The same signed content in other bytes: another hash, but our signature, our
// sequence and our payout. Another body field comes first, which the chain's
// TxRaw decoder overrides with the last one (ours).
const rewrapped = (signedHex) => `0x0a0141${signedHex.slice(2)}`;

test("a payout included under another hash is recognised by its signed content, never waited for again", async () => {
  await fixture(async ({ model, ledger, collector, pendingPath }) => {
    await assert.rejects(collector.runOnce(), { code: "collect_outcome_unsettled" });
    const [ours] = model.state.broadcasts;
    const { txHash } = commitForeign(model, rewrapped(ours));
    const result = await collector.runOnce();
    assert.deepEqual({ ...result }, { action: "collected", transactionHash: txHash, height: 150 });
    assert.equal(ledger.nextNonce(), 1);
    assert.equal(existsSync(pendingPath), false);
  }, { settleMs: 6_000 });
});

test("a sequence consumed by any other content, or a file without the signed bytes, stays unsettled", async () => {
  for (const legacy of [false, true]) {
    await fixture(async ({ model, ledger, collector, pendingPath }) => {
      await assert.rejects(collector.runOnce(), { code: "collect_outcome_unsettled" });
      const [ours] = model.state.broadcasts;
      const { signedHex, ...old } = JSON.parse(readFileSync(pendingPath, "utf8"));
      assert.equal(signedHex, ours);
      if (legacy) writeFileSync(pendingPath, JSON.stringify(old), { mode: 0o600 });
      commitForeign(model, legacy ? rewrapped(ours) : "0x0a0141120142");
      await assert.rejects(collector.runOnce(), { code: "collect_outcome_unsettled" });
      assert.equal(ledger.nextNonce(), null);
      assert.equal(existsSync(pendingPath), true);
    }, { settleMs: 6_000 });
  }
});

test("a stop between the recorded sequence and the removal of the file only leaves the file to remove", async () => {
  await fixture(async ({ model, ledger, collector, pendingPath }) => {
    await assert.rejects(collector.runOnce(), { code: "collect_outcome_unsettled" });
    const saved = readFileSync(pendingPath);
    includeFirstBroadcast(model);
    assert.equal((await collector.runOnce()).action, "collected");
    writeFileSync(pendingPath, saved, { mode: 0o600 });
    assert.equal((await collector.runOnce()).action, "collected");
    assert.equal(ledger.nextNonce(), 1);
    assert.equal(existsSync(pendingPath), false);
  }, { settleMs: 6_000 });
});

test("a failed payout still consumed its sequence: recorded and reported", async () => {
  await fixture(async ({ ledger, collector }) => {
    const result = await collector.runOnce();
    assert.equal(result.action, "collect_failed_on_chain");
    assert.equal(result.code, "collect_transaction_failed");
    assert.equal(ledger.nextNonce(), 1);
  }, { onSleep: (model) => includeFirstBroadcast(model, { code: 5 }) });
});

test("an unreadable write-ahead file stops before any send", async () => {
  await fixture(async ({ model, collector, pendingPath }) => {
    writeFileSync(pendingPath, "{}");
    await assert.rejects(collector.runOnce(), { code: "collect_pending_unreadable" });
    assert.deepEqual(model.state.broadcasts, []);
  });
});

test("the ledger accepts an account transaction only at its next nonce and while no transfer holds bytes", async () => {
  await fixture(async ({ ledger }) => {
    const lease = ledger.acquireLease("c".repeat(32), { nowMs: Date.now(), ttlMs: 60_000 });
    assert.deepEqual({ ...ledger.recordAccountTransaction(lease, 7) }, { nextNonce: 8 });
    assert.throws(() => ledger.recordAccountTransaction(lease, 7));
    assert.throws(() => ledger.recordAccountTransaction(lease, 9));
    assert.throws(() => ledger.recordAccountTransaction(lease, -1));
    assert.deepEqual({ ...ledger.recordAccountTransaction(lease, 8) }, { nextNonce: 9 });
    const transferId = `0x${"ab".repeat(32)}`;
    ledger.claim(lease, { transferId, sourceRef: transferId, approvalDigest: `0x${"b".repeat(64)}`, requestHash: `0x${"d".repeat(64)}` });
    // A claimed row has no bytes: still accepted.
    assert.deepEqual({ ...ledger.recordAccountTransaction(lease, 9) }, { nextNonce: 10 });
    ledger.recordSigned(lease, { transferId, nonce: 10, signedHex: "0x0102", transactionHash: `0x${"e".repeat(64)}` });
    assert.throws(() => ledger.recordAccountTransaction(lease, 11));
    assert.throws(() => ledger.recordAccountTransaction({ ...lease, epoch: lease.epoch + 1 }, 11));
  });
});

test("MsgCollectOutboundFees encoding, its timeout height and its simulation response", () => {
  const message = encodeCollectOutboundFees({ submitter: SUBMITTER });
  assert.deepEqual(message, Buffer.concat([Buffer.from([0x0a, SUBMITTER.length]), Buffer.from(SUBMITTER)]));
  assert.throws(() => encodeCollectOutboundFees({ submitter: "cosmos1abc" }));
  const base = { messageBytes: message, publicKey: SUBMITTER_KEY.compressedPublicKey, accountNumber: "5", sequence: "0",
    gasLimit: "100000", feeAmount: "1", chainId: "xitcoin-testnet-pq-1" };
  const doc = buildXitcoinSignDoc({ ...base, typeUrl: MSG_COLLECT_OUTBOUND_FEES, timeoutHeight: "130" });
  assert.ok(doc.bodyBytes.includes(Buffer.from(MSG_COLLECT_OUTBOUND_FEES)));
  // Always a timeout height for the payout, never one for an attestation; no other message.
  assert.throws(() => buildXitcoinSignDoc({ ...base, typeUrl: MSG_COLLECT_OUTBOUND_FEES }));
  assert.throws(() => buildXitcoinSignDoc({ ...base, typeUrl: MSG_SUBMIT_ATTESTATION, timeoutHeight: "130" }));
  assert.throws(() => buildXitcoinSignDoc({ ...base, typeUrl: "/cosmos.bank.v1beta1.MsgSend", timeoutHeight: "130" }));
  // An attestation transaction is byte-for-byte what it was.
  assert.deepEqual(buildXitcoinSignDoc({ ...base }).bodyBytes, buildXitcoinSignDoc({ ...base, typeUrl: MSG_SUBMIT_ATTESTATION }).bodyBytes);

  const field = (number, bytes) => Buffer.concat([Buffer.from([number * 8 + 2, bytes.length]), bytes]);
  const gas = field(1, Buffer.from([0x08, 0x01, 0x10, 0x64]));
  const response = (type, fields) => Buffer.concat([gas, field(2, Buffer.concat([field(2, Buffer.from("log")),
    field(4, Buffer.concat([field(1, Buffer.from(type)), field(2, fields)]))]))]);
  const TYPE = "/cosmos.evm.bridge.v1.MsgCollectOutboundFeesResponse";
  assert.deepEqual({ ...decodeSimulateCollect(response(TYPE, Buffer.concat([Buffer.from([0x08, 0x02]), field(2, Buffer.from("25"))]))) },
    { gasUsed: 100n, count: 2, amount: "25" });
  assert.deepEqual({ ...decodeSimulateCollect(response(TYPE, Buffer.alloc(0))) }, { gasUsed: 100n, count: 0, amount: "0" });
  for (const bad of [
    response("/cosmos.evm.bridge.v1.MsgSubmitAttestationResponse", Buffer.alloc(0)),
    response(TYPE, Buffer.from([0x08, 0x65])), // 101 commissions
    response(TYPE, Buffer.from([0x08, 0x01])), // a count without an amount
    response(TYPE, field(2, Buffer.from("01"))),
    gas,
  ]) assert.throws(() => decodeSimulateCollect(bad));
});
