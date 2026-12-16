import test from "node:test";
import assert from "node:assert/strict";

import { approvalBackoffSeconds, approveFinalizedTransfer, buildTransferApprovalRequest, runApprovalOnlyCycle, scanFinalizedBatch } from "../src/coordinator.js";
import { PolicyRefusal } from "../src/refusals.js";
import { authorizeSignerRequest, createSignerPolicy } from "../src/signer-service.js";
import { buildApprovalRequest } from "../src/approvals.js";
import { XITCOIN_TESTNET_ROUTE_ID, DIRECTION_INBOUND } from "../src/protocol.js";
import { SigningKey, computeAddress } from "ethers";
import { randomBytes } from "node:crypto";
import { RelayStore } from "../src/store.js";
import { FinalityViolation } from "../src/watchers.js";
import { RetirementUnproven } from "../src/approval-retirement.js";

const blockHash = `0x${"11".repeat(32)}`;
const txHash = `0x${"22".repeat(32)}`;
const routeBytes = `0x${"33".repeat(32)}`;
const vault = "0x1111111111111111111111111111111111111111";

function watcher(overrides = {}) {
  return {
    async latestFinalizedHeight() { return 12; },
    async events(from, to) {
      return [{
        sourceChain: "cronos", sourceRef: "deposit-1", routeId: "route",
        blockHeight: from, blockHash, payload: { amount: "10" },
      }];
    },
    async verifyCanonicalEvent() { return true; },
    async canonicalBlock(height) { return { number: height, hash: blockHash }; },
    ...overrides,
  };
}

test("scan loop finalizes observations and advances a canonical checkpoint", async () => {
  const store = new RelayStore();
  const result = await scanFinalizedBatch({ watcher: watcher(), store, sourceChain: "cronos", startHeight: 10, maxBatch: 2 });
  assert.deepEqual(result, { from: 10, to: 11, observed: 1, idle: false });
  assert.equal(store.get("cronos", "deposit-1").state, "finalized");
  assert.equal(store.checkpoint("cronos").block_height, 11);
  const resumed = await scanFinalizedBatch({ watcher: watcher(), store, sourceChain: "cronos", startHeight: 1, maxBatch: 2 });
  assert.equal(resumed.from, 12);
  assert.equal(resumed.to, 12);
  store.close();
});

test("each chain is scanned with its own batch", async () => {
  const store = new RelayStore();
  const quiet = watcher({ async latestFinalizedHeight() { return 10_000; }, async events() { return []; } });
  const cycle = (options) => runApprovalOnlyCycle({ store, cronosWatcher: quiet, xitcoinWatcher: quiet, clients: [], authorizedSigners: [],
    routeId: XITCOIN_TESTNET_ROUTE_ID, cronosRouteId: routeBytes, cronosChainId: 338, cronosVault: vault, xitcoinChainId: "xitcoin-testnet-pq-1",
    maximumAmount: "10", ...options });
  const first = await cycle({ maxBatches: { cronos: 400, xitcoin: 90 } });
  assert.deepEqual([first.scans.cronos.to, first.scans.xitcoin.to], [400, 90]);
  const second = await cycle({});
  assert.deepEqual([second.scans.cronos.to, second.scans.xitcoin.to], [900, 190]);
  store.close();
});

test("maps an exact Cronos event to one canonical inbound approval request", () => {
  const store = new RelayStore();
  const depositId = `0x${"44".repeat(32)}`;
  store.observe({ sourceChain: "cronos", sourceRef: depositId.slice(2), routeId: routeBytes,
    blockHeight: 10, blockHash, transactionHash: txHash, logIndex: 2,
    payload: { depositId, nonce: "7", destination: "xtc1zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg32rdvg9", amount: "10" } });
  const transfer = store.transition("cronos", depositId.slice(2), "finalized");
  const request = buildTransferApprovalRequest({ transfer, routeId: XITCOIN_TESTNET_ROUTE_ID,
    cronosRouteId: routeBytes, cronosChainId: 338, cronosVault: vault, xitcoinChainId: "xitcoin-testnet-pq-1", deadlineUnix: 2_000_000_000 });
  assert.equal(request.direction, "cronos_to_xitcoin");
  assert.equal(request.payload.routeId, XITCOIN_TESTNET_ROUTE_ID);
  assert.equal(request.payload.sourceRef, depositId);
  assert.deepEqual(request.payload.sourceEvidence, { blockHeight: 10, blockHash, transactionHash: txHash, eventIndex: 2 });
  store.close();
});

test("maps an exact Xitcoin event to one canonical outbound approval request", () => {
  const store = new RelayStore();
  const requestId = `0x${"55".repeat(32)}`;
  store.observe({ sourceChain: "xitcoin", sourceRef: requestId, routeId: XITCOIN_TESTNET_ROUTE_ID,
    blockHeight: 11, blockHash, transactionHash: txHash, messageIndex: 3,
    payload: { requestId, destination: "0x2222222222222222222222222222222222222222", amount: "20", nonce: "8" } });
  const transfer = store.transition("xitcoin", requestId, "finalized");
  const request = buildTransferApprovalRequest({ transfer, routeId: XITCOIN_TESTNET_ROUTE_ID,
    cronosRouteId: routeBytes, cronosChainId: 338, cronosVault: vault, xitcoinChainId: "xitcoin-testnet-pq-1", signerSetVersion: 1, deadlineUnix: 2_000_000_000 });
  assert.equal(request.direction, "xitcoin_to_cronos");
  assert.equal(request.payload.sourceBurnId, requestId);
  assert.equal(request.payload.chainId, 338);
  assert.deepEqual(request.payload.sourceEvidence, { blockHeight: 11, blockHash, transactionHash: txHash, eventIndex: 3 });
  store.close();
});

test("refuses ambiguous or mismatched stored source evidence", () => {
  const store = new RelayStore();
  const depositId = `0x${"66".repeat(32)}`;
  store.observe({ sourceChain: "cronos", sourceRef: depositId, routeId: routeBytes,
    blockHeight: 10, blockHash, payload: { depositId, nonce: "1", destination: "xtc1zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg32rdvg9", amount: "1" } });
  const transfer = store.transition("cronos", depositId, "finalized");
  assert.throws(() => buildTransferApprovalRequest({ transfer, routeId: XITCOIN_TESTNET_ROUTE_ID,
    cronosRouteId: routeBytes, cronosChainId: 338, cronosVault: vault, xitcoinChainId: "xitcoin-testnet-pq-1", deadlineUnix: 2_000_000_000 }), /bytes32/);
  store.close();
});

test("scan loop remains idle at the finalized tip", async () => {
  const store = new RelayStore();
  store.advanceCheckpoint("cronos", 12, blockHash);
  const result = await scanFinalizedBatch({ watcher: watcher(), store, sourceChain: "cronos" });
  assert.equal(result.idle, true);
  assert.equal(result.observed, 0);
  store.close();
});

test("scan loop stops before checkpointing invalid source or block identity", async () => {
  const store = new RelayStore();
  await assert.rejects(() => scanFinalizedBatch({
    watcher: watcher({ async events() { return [{
      sourceChain: "xitcoin", sourceRef: "wrong", routeId: "route",
      blockHeight: 10, blockHash, payload: {},
    }]; } }),
    store, sourceChain: "cronos", startHeight: 10,
  }), FinalityViolation);
  assert.equal(store.checkpoint("cronos"), undefined);

  await assert.rejects(() => scanFinalizedBatch({
    watcher: watcher({ async events() { return []; }, async canonicalBlock() { return { number: 9, hash: blockHash }; } }),
    store, sourceChain: "cronos", startHeight: 10,
  }), FinalityViolation);
  assert.equal(store.checkpoint("cronos"), undefined);
  store.close();
});

test("approval coordinator advances only after a valid quorum and is restart-safe", async () => {
  const store = new RelayStore();
  const record = { sourceChain: "cronos", sourceRef: `0x${"aa".repeat(32)}`, routeId: "route", blockHeight: 10, blockHash, payload: { amount: "10" } };
  store.observe(record);
  store.transition("cronos", record.sourceRef, "finalized");
  const keys = Array.from({ length: 3 }, () => new SigningKey(randomBytes(32)));
  const addresses = keys.map((key) => computeAddress(key.publicKey));
  const request = buildApprovalRequest({ direction: DIRECTION_INBOUND, payload: {
    destinationChainId: "xitcoin", routeId: "cronos-xitcoin-xtc-v1", sourceChainId: "25", sourceRef: record.sourceRef,
    nonce: "7", destination: "xtc1zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg32rdvg9", amount: "10", deadlineUnix: 2_000_000_000,
  } });
  const clients = keys.slice(0, 2).map((key, index) => ({ identity: `signer-${index}`, async approve(value) {
    return { digest: value.digest, signer: addresses[index], signature: key.sign(value.digest).serialized };
  } }));
  const result = await approveFinalizedTransfer({ store, sourceChain: "cronos", sourceRef: record.sourceRef, request, clients, authorizedSigners: addresses, nowUnix: 1_900_000_000 });
  assert.equal(result.transfer.state, "approved");
  assert.equal(result.approvals.length, 2);
  assert.equal(store.approvalRequest("cronos", record.sourceRef).digest, request.digest);
  const restarted = await approveFinalizedTransfer({ store, sourceChain: "cronos", sourceRef: record.sourceRef, request, clients, authorizedSigners: addresses, nowUnix: 1_900_000_000 });
  assert.equal(restarted.idempotent, true);
  store.close();
});

test("approval coordinator never changes a persisted request after a failed quorum", async () => {
  const store = new RelayStore();
  const record = { sourceChain: "cronos", sourceRef: `0x${"cc".repeat(32)}`, routeId: "route", blockHeight: 10, blockHash, payload: { amount: "10" } };
  store.observe(record);
  store.transition("cronos", record.sourceRef, "finalized");
  const keys = Array.from({ length: 3 }, () => new SigningKey(randomBytes(32)));
  const addresses = keys.map((key) => computeAddress(key.publicKey));
  const request = buildApprovalRequest({ direction: DIRECTION_INBOUND, payload: {
    destinationChainId: "xitcoin", routeId: "cronos-xitcoin-xtc-v1", sourceChainId: "25", sourceRef: record.sourceRef,
    nonce: "7", destination: "xtc1zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg32rdvg9", amount: "10", deadlineUnix: 2_000_000_000,
  } });
  await assert.rejects(() => approveFinalizedTransfer({
    store, sourceChain: "cronos", sourceRef: record.sourceRef, request, clients: [], authorizedSigners: addresses, nowUnix: 1_900_000_000,
  }), /insufficient/);
  assert.equal(store.approvalRequest("cronos", record.sourceRef).digest, request.digest);
  await assert.rejects(() => approveFinalizedTransfer({
    store, sourceChain: "cronos", sourceRef: record.sourceRef,
    request: buildApprovalRequest({ direction: DIRECTION_INBOUND, payload: { ...request.payload, deadlineUnix: 2_000_000_001 } }),
    clients: [], authorizedSigners: addresses, nowUnix: 1_900_000_000,
  }), /conflicting/);
  store.close();
});

test("approval-only cycle scans both chains and stops after a two-of-three quorum", async () => {
  const store = new RelayStore();
  const depositId = `0x${"77".repeat(32)}`;
  const keys = Array.from({ length: 3 }, () => new SigningKey(randomBytes(32)));
  const addresses = keys.map((key) => computeAddress(key.publicKey));
  const clients = keys.map((key, index) => ({ identity: `signer-${index + 1}`, async approve(request) {
    return { signer: addresses[index], digest: request.digest, signature: key.sign(request.digest).serialized };
  } }));
  const cronosWatcher = watcher({
    async latestFinalizedHeight() { return 10; },
    async events() { return [{ sourceChain: "cronos", sourceRef: depositId.slice(2), routeId: routeBytes,
      blockHeight: 10, blockHash, transactionHash: txHash, logIndex: 2,
      payload: { depositId, nonce: "7", destination: "xtc1zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg32rdvg9", amount: "10" } }]; },
  });
  const xitcoinWatcher = watcher({
    async latestFinalizedHeight() { return 0; },
    async events() { return []; },
  });
  const result = await runApprovalOnlyCycle({ store, cronosWatcher, xitcoinWatcher, clients,
    authorizedSigners: addresses, routeId: XITCOIN_TESTNET_ROUTE_ID, cronosRouteId: routeBytes,
    cronosChainId: 338, cronosVault: vault, xitcoinChainId: "xitcoin-testnet-pq-1", maximumAmount: "1000", nowUnix: 1_900_000_000, startHeights: { cronos: 10, xitcoin: 1 } });
  assert.equal(result.mode, "approval_only");
  assert.equal(result.approved, 1);
  assert.equal(result.submissions, 0);
  assert.equal(store.get("cronos", depositId.slice(2)).state, "approved");
  assert.equal(store.approvals("cronos", depositId.slice(2)).length, 2);
  store.close();
});

test("approval-only cycle persists the request and fails closed without quorum", async () => {
  const store = new RelayStore();
  const requestId = `0x${"88".repeat(32)}`;
  const keys = Array.from({ length: 3 }, () => new SigningKey(randomBytes(32)));
  const addresses = keys.map((key) => computeAddress(key.publicKey));
  const xitcoinWatcher = watcher({
    async latestFinalizedHeight() { return 11; },
    async events() { return [{ sourceChain: "xitcoin", sourceRef: requestId, routeId: XITCOIN_TESTNET_ROUTE_ID,
      blockHeight: 11, blockHash, transactionHash: txHash, messageIndex: 1,
      payload: { requestId, destination: "0x2222222222222222222222222222222222222222", amount: "20", nonce: "8" } }]; },
    async canonicalBlock(height) { return { height, hash: blockHash }; },
  });
  // No signer: the round fails for this transfer only; it is retried later
  // with a backoff and never marked failed.
  const report = await runApprovalOnlyCycle({ store,
    cronosWatcher: watcher({ async latestFinalizedHeight() { return 0; } }), xitcoinWatcher, clients: [],
    authorizedSigners: addresses, routeId: XITCOIN_TESTNET_ROUTE_ID, cronosRouteId: routeBytes,
    cronosChainId: 338, cronosVault: vault, xitcoinChainId: "xitcoin-testnet-pq-1", maximumAmount: "1000", nowUnix: 1_900_000_000, startHeights: { cronos: 1, xitcoin: 11 } });
  assert.deepEqual(report.refused, []);
  assert.deepEqual(report.deferred.map((item) => [item.sourceRef, item.code, item.attempts, item.retryAt]),
    [[requestId, "approval_failed", 1, 1_900_000_015]]);
  assert.equal(store.get("xitcoin", requestId).state, "finalized");
  assert.equal(store.approvalRequest("xitcoin", requestId).deadlineUnix, 1_900_000_300);
  assert.equal(store.approvals("xitcoin", requestId).length, 0);
  store.close();
});

test("an expired persisted approval request is re-issued for the same source deposit, never reused", async () => {
  const store = new RelayStore();
  const depositId = `0x${"99".repeat(32)}`;
  const keys = Array.from({ length: 3 }, () => new SigningKey(randomBytes(32)));
  const addresses = keys.map((key) => computeAddress(key.publicKey));
  let online = false;
  const seen = [];
  const clients = keys.map((key, index) => ({ identity: `signer-${index + 1}`, async approve(request) {
    seen.push(request);
    if (!online) throw new Error("offline");
    return { signer: addresses[index], digest: request.digest, signature: key.sign(request.digest).serialized };
  } }));
  const cronosWatcher = watcher({
    async latestFinalizedHeight() { return 10; },
    async events() { return [{ sourceChain: "cronos", sourceRef: depositId.slice(2), routeId: routeBytes,
      blockHeight: 10, blockHash, transactionHash: txHash, logIndex: 2,
      payload: { depositId, nonce: "7", destination: "xtc1zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg32rdvg9", amount: "10" } }]; },
  });
  const xitcoinWatcher = watcher({ async latestFinalizedHeight() { return 0; }, async events() { return []; } });
  // The destination check: unproven until told otherwise.
  let proof = new RetirementUnproven("deadline_not_passed");
  const checks = [];
  const verifyRetired = async (input) => {
    checks.push(input);
    if (proof instanceof Error) throw proof;
    return proof;
  };
  const cycle = (nowUnix, options = {}) => runApprovalOnlyCycle({ store, cronosWatcher, xitcoinWatcher, clients,
    authorizedSigners: addresses, routeId: XITCOIN_TESTNET_ROUTE_ID, cronosRouteId: routeBytes,
    cronosChainId: 338, cronosVault: vault, xitcoinChainId: "xitcoin-testnet-pq-1", approvalWindowSeconds: 300, maximumAmount: "1000",
    nowUnix, startHeights: { cronos: 10, xitcoin: 1 }, verifyRetired, ...options });
  const deferredCode = (report) => report.deferred.map((item) => item.code);

  assert.deepEqual(deferredCode(await cycle(1_900_000_000)), ["approval_quorum_not_reached"]);
  const first = store.approvalRequest("cronos", depositId.slice(2));
  assert.equal(first.deadlineUnix, 1_900_000_300);
  assert.ok(seen.every((request) => !Object.hasOwn(request, "reissue")));
  // Still valid: reused unchanged.
  assert.deepEqual(deferredCode(await cycle(1_900_000_200)), ["approval_quorum_not_reached"]);
  assert.deepEqual(store.approvalRequest("cronos", depositId.slice(2)), first);
  // Expired but inside the grace window: neither reused nor re-issued.
  const waiting = await cycle(1_900_000_400);
  assert.equal(waiting.awaitingReissue, 1);
  assert.deepEqual(waiting.reissueWaiting, ["approval_reissue_grace"]);
  assert.equal(waiting.approved, 0);
  assert.equal(checks.length, 0);
  // After the grace window, but the destination does not show the expired
  // request dead (or no verifier is configured): still waiting, unchanged.
  online = true;
  for (const [code, options] of [["deadline_not_passed", {}], ["transfer_processed", {}], ["retirement_verifier_missing", { verifyRetired: undefined }]]) {
    proof = new RetirementUnproven(code);
    const unproven = await cycle(1_900_000_500, options);
    assert.deepEqual([unproven.approved, unproven.awaitingReissue, unproven.reissueWaiting], [0, 1, [code]]);
    assert.deepEqual(store.approvalRequest("cronos", depositId.slice(2)), first);
  }
  assert.equal(checks.at(-1).previousDeadlineUnix, first.deadlineUnix);
  assert.equal(checks.at(-1).request.deadlineUnix, 1_900_000_800);
  // Proven dead: re-issued with a new deadline for the same deposit, and every
  // signer receives the explicit re-issue declaration.
  proof = { retired: true, destination: "xitcoin", height: 9, blockTime: 1_900_000_301 };
  seen.length = 0;
  const result = await cycle(1_900_000_500);
  assert.equal(result.approved, 1);
  const reissued = store.approvalRequest("cronos", depositId.slice(2));
  assert.equal(reissued.deadlineUnix, 1_900_000_800);
  assert.notEqual(reissued.digest, first.digest);
  assert.deepEqual({ ...reissued.payload, deadlineUnix: 0 }, { ...first.payload, deadlineUnix: 0 });
  assert.equal(seen.length, 3);
  assert.ok(seen.every((request) => request.digest === reissued.digest
    && JSON.stringify(request.reissue) === JSON.stringify({ previousDigest: first.digest, previousDeadlineUnix: first.deadlineUnix })));
  assert.equal(store.get("cronos", depositId.slice(2)).state, "approved");
  assert.ok(store.approvals("cronos", depositId.slice(2)).every((approval) => approval.digest === reissued.digest));
  assert.deepEqual(store.approvalHistory("cronos", depositId.slice(2)).map((row) => [JSON.parse(row.approval_request).digest, row.replaced_by]),
    [[first.digest, reissued.digest]]);
  store.close();
});

test("the store re-issues only an expired request and drops approvals for the expired digest", () => {
  const store = new RelayStore();
  const ref = `0x${"ab".repeat(32)}`;
  store.observe({ sourceChain: "cronos", sourceRef: ref, routeId: "route", blockHeight: 10, blockHash, payload: { amount: "10" } });
  store.transition("cronos", ref, "finalized");
  const payload = { destinationChainId: "xitcoin", routeId: "cronos-xitcoin-xtc-v1", sourceChainId: "25", sourceRef: ref,
    nonce: "7", destination: "xtc1zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg32rdvg9", amount: "10" };
  const old = buildApprovalRequest({ direction: DIRECTION_INBOUND, payload: { ...payload, deadlineUnix: 1_000 } });
  const next = buildApprovalRequest({ direction: DIRECTION_INBOUND, payload: { ...payload, deadlineUnix: 3_000 } });
  store.persistApprovalRequest("cronos", ref, old);
  store.recordApproval("cronos", ref, { signer: "0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf", digest: old.digest, signature: `0x${"11".repeat(65)}` });
  assert.throws(() => store.reissueApprovalRequest("cronos", ref, old, next, { nowUnix: 999 }), /only an expired/);
  assert.throws(() => store.reissueApprovalRequest("cronos", ref, next, next, { nowUnix: 2_000 }), /only an expired|conflicting/);
  assert.equal(store.reissueApprovalRequest("cronos", ref, old, next, { nowUnix: 2_000 }).digest, next.digest);
  assert.equal(store.approvals("cronos", ref).length, 0);
  assert.throws(() => store.reissueApprovalRequest("cronos", ref, old, next, { nowUnix: 2_000 }), /conflicting/);
  store.close();
});

test("a given-up approval whose replay key the destination shows used is routed to its submitter, never re-issued", async () => {
  const { approvedTransfer } = await import("./fixtures/durable-adapter.js");
  const { returnExpiredApprovals } = await import("../src/coordinator.js");
  const { TESTNET_ROUTE_ID } = await import("../src/preflight.js");
  const store = new RelayStore();
  const { sourceChain, sourceRef, request } = approvedTransfer(store, "cronos", 1, { deadlineUnix: 1_900_000_030 });
  const build = (transfer, deadlineUnix) => buildTransferApprovalRequest({ transfer: { ...transfer, state: "finalized" },
    routeId: XITCOIN_TESTNET_ROUTE_ID, cronosRouteId: TESTNET_ROUTE_ID, cronosChainId: 338, cronosVault: "0x1c94273C0b199b139D82da3786C9eCbE189D5919",
    xitcoinChainId: "xitcoin-testnet-pq-1", signerSetVersion: 1, deadlineUnix });
  const checks = [];
  const verifyRetired = async (input) => { checks.push(input); throw new RetirementUnproven("transfer_processed"); };
  const cycle = () => returnExpiredApprovals({ store, build, nowUnix: 1_900_000_500, windowSeconds: 600, verifyRetired });
  // Without the submitter's request nothing happens.
  assert.deepEqual(await cycle(), { returned: 0, processedElsewhere: 0, waiting: [], failed: [] });
  assert.equal(store.requestReissue(sourceChain, sourceRef, { digest: request.digest }), true);
  assert.deepEqual(await cycle(), { returned: 0, processedElsewhere: 1, waiting: ["transfer_processed"], failed: [] });
  assert.equal(store.processedElsewhere(sourceChain, sourceRef), request.digest);
  assert.equal(store.get(sourceChain, sourceRef).state, "approved");
  assert.equal(store.approvalRequest(sourceChain, sourceRef).digest, request.digest);
  // Flagged once: never checked or re-issued again; the submitter completes it.
  assert.deepEqual(await cycle(), { returned: 0, processedElsewhere: 0, waiting: ["awaiting_release_elsewhere"], failed: [] });
  assert.equal(checks.length, 1);
  assert.throws(() => store.returnForReissue(sourceChain, sourceRef, request, build(store.get(sourceChain, sourceRef), 1_900_001_000),
    { nowUnix: 1_900_000_500 }), /not awaiting/);
  store.close();
});

// Audit regression: one transfer the signers refuse (a burn to the vault
// itself, a deposit above their ceiling) used to throw out of the cycle on
// every round and block every transfer behind it.
function poisonFixture({ burnDestination = vault, burnAmount = "1", depositAmount = "10", signerPolicy } = {}) {
  const store = new RelayStore();
  const keys = Array.from({ length: 3 }, () => new SigningKey(randomBytes(32)));
  const addresses = keys.map((key) => computeAddress(key.publicKey));
  const policy = signerPolicy ?? createSignerPolicy({ routeIds: [XITCOIN_TESTNET_ROUTE_ID], cronosChainIds: [338],
    xitcoinChainIds: ["xitcoin-testnet-pq-1"], cronosVaults: [vault], maximumAmount: "1000" });
  const asked = [];
  const clients = keys.map((key, index) => ({ identity: `signer-${index + 1}`, async approve(request) {
    asked.push(request.digest);
    const canonical = authorizeSignerRequest({ request, policy, nowUnix: clock.now });
    return { signer: addresses[index], digest: canonical.digest, signature: key.sign(canonical.digest).serialized };
  } }));
  const burnId = `0x${"44".repeat(32)}`, depositId = `0x${"99".repeat(32)}`;
  const clock = { now: 1_900_000_000, cronosHeight: 0 };
  const xitcoinWatcher = watcher({ async latestFinalizedHeight() { return 5; },
    async events() { return [{ sourceChain: "xitcoin", sourceRef: burnId, routeId: XITCOIN_TESTNET_ROUTE_ID, blockHeight: 5, blockHash,
      transactionHash: txHash, messageIndex: 0, payload: { requestId: burnId, sender: "xtc1x", destination: burnDestination, amount: burnAmount, nonce: "1" } }]; },
    async canonicalBlock(height) { return { height, hash: blockHash }; } });
  const cronosWatcher = watcher({ async latestFinalizedHeight() { return clock.cronosHeight; },
    async events(from, to) { return from <= 10 && to >= 10 ? [{ sourceChain: "cronos", sourceRef: depositId.slice(2), routeId: routeBytes,
      blockHeight: 10, blockHash, transactionHash: txHash, logIndex: 0,
      payload: { depositId, nonce: "1", destination: "xtc1zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg32rdvg9", amount: depositAmount } }] : []; } });
  const cycle = () => runApprovalOnlyCycle({ store, cronosWatcher, xitcoinWatcher, clients, authorizedSigners: addresses,
    routeId: XITCOIN_TESTNET_ROUTE_ID, cronosRouteId: routeBytes, cronosChainId: 338, cronosVault: vault,
    xitcoinChainId: "xitcoin-testnet-pq-1", maximumAmount: "1000", approvalWindowSeconds: 300, nowUnix: clock.now,
    startHeights: { cronos: 1, xitcoin: 1 }, verifyRetired: async () => ({ retired: true }) });
  return { store, clock, cycle, asked, burnId, depositRef: depositId.slice(2) };
}

test("a burn to the vault itself is refused before any signer is asked and never blocks a later deposit", async () => {
  const { store, clock, cycle, asked, burnId, depositRef } = poisonFixture();
  const first = await cycle();
  assert.deepEqual(first.refused, [{ sourceChain: "xitcoin", sourceRef: burnId, code: "recipient_not_allowed" }]);
  assert.equal(asked.length, 0);
  const burn = store.get("xitcoin", burnId);
  assert.deepEqual([burn.state, JSON.parse(burn.error)], ["failed", { refused: "recipient_not_allowed" }]);
  assert.equal(store.approvalRequest("xitcoin", burnId), undefined);
  // The legitimate deposit that finalizes afterwards is approved at once.
  clock.cronosHeight = 20;
  clock.now += 150;
  const second = await cycle();
  assert.deepEqual([second.approved, second.refused.length, second.deferred.length], [1, 0, 0]);
  assert.equal(store.get("cronos", depositRef).state, "approved");
  store.close();
});

test("zero, dead and vault recipients and amounts above the ceiling become failed transfers with a reason", async () => {
  for (const [destination, amount, code] of [["0x000000000000000000000000000000000000dEaD", "1", "recipient_not_allowed"],
    ["0x2222222222222222222222222222222222222222", "1001", "amount_out_of_policy"]]) {
    const { store, clock, cycle, asked, burnId, depositRef } = poisonFixture({ burnDestination: destination, burnAmount: amount });
    clock.cronosHeight = 20;
    const report = await cycle();
    assert.deepEqual(report.refused.map((item) => item.code), [code]);
    assert.equal(store.get("xitcoin", burnId).state, "failed");
    assert.equal(store.get("cronos", depositRef).state, "approved");
    assert.equal(asked.length, 2 * 1 + 1, "only the deposit reached the signers");
    store.close();
  }
  const { store, clock, cycle, depositRef } = poisonFixture({ burnDestination: "0x2222222222222222222222222222222222222222", depositAmount: "5000" });
  clock.cronosHeight = 20;
  const report = await cycle();
  assert.deepEqual(report.refused, [{ sourceChain: "cronos", sourceRef: depositRef, code: "amount_out_of_policy" }]);
  assert.equal(report.approved, 1);
  store.close();
});

test("signer refusals are permanent only when no quorum is possible; anything else backs off without blocking", async () => {
  // Signers stricter than the coordinator (a lower ceiling): every signer
  // refuses under a permanent rule, so the transfer fails.
  const strict = createSignerPolicy({ routeIds: [XITCOIN_TESTNET_ROUTE_ID], cronosChainIds: [338],
    xitcoinChainIds: ["xitcoin-testnet-pq-1"], cronosVaults: [vault], maximumAmount: "5" });
  const refused = poisonFixture({ burnDestination: "0x2222222222222222222222222222222222222222", burnAmount: "9", signerPolicy: strict });
  const report = await refused.cycle();
  assert.deepEqual(report.refused.map((item) => item.code), ["amount_out_of_policy"]);
  assert.equal(refused.store.get("xitcoin", refused.burnId).state, "failed");
  refused.store.close();

  // A transient failure (signers unavailable): the transfer backs off, the
  // next transfer is still processed, and the retry happens after the backoff.
  const store = new RelayStore();
  const keys = Array.from({ length: 3 }, () => new SigningKey(randomBytes(32)));
  const addresses = keys.map((key) => computeAddress(key.publicKey));
  const first = `0x${"51".repeat(32)}`, second = `0x${"52".repeat(32)}`;
  let calls = 0;
  const clients = keys.map((key, index) => ({ identity: `signer-${index + 1}`, async approve(request) {
    calls += 1;
    if (request.payload.sourceBurnId === first && index > 0) throw new PolicyRefusal(index === 1 ? "amount_out_of_policy" : "source_unverified");
    return { signer: addresses[index], digest: request.digest, signature: key.sign(request.digest).serialized };
  } }));
  const burn = (requestId, height) => ({ sourceChain: "xitcoin", sourceRef: requestId, routeId: XITCOIN_TESTNET_ROUTE_ID, blockHeight: height,
    blockHash, transactionHash: txHash, messageIndex: 0,
    payload: { requestId, sender: "xtc1x", destination: "0x2222222222222222222222222222222222222222", amount: "3", nonce: String(height) } });
  const xitcoinWatcher = watcher({ async latestFinalizedHeight() { return 6; },
    async events(from, to) { return [burn(first, 5), burn(second, 6)].filter((item) => item.blockHeight >= from && item.blockHeight <= to); },
    async canonicalBlock(height) { return { height, hash: blockHash }; } });
  const cycle = (nowUnix) => runApprovalOnlyCycle({ store, cronosWatcher: watcher({ async latestFinalizedHeight() { return 0; } }),
    xitcoinWatcher, clients, authorizedSigners: addresses, routeId: XITCOIN_TESTNET_ROUTE_ID, cronosRouteId: routeBytes,
    cronosChainId: 338, cronosVault: vault, xitcoinChainId: "xitcoin-testnet-pq-1", maximumAmount: "1000", nowUnix,
    startHeights: { cronos: 1, xitcoin: 5 } });
  const one = await cycle(1_900_000_000);
  assert.equal(one.approved, 1);
  assert.deepEqual(one.deferred.map((item) => [item.sourceRef, item.code, item.refusals, item.retryAt]),
    [[first, "approval_quorum_not_reached", ["amount_out_of_policy", "source_unverified"], 1_900_000_015]]);
  assert.equal(store.get("xitcoin", second).state, "approved");
  assert.equal(JSON.parse(store.get("xitcoin", first).error).deferred, "approval_quorum_not_reached");
  // Inside the backoff: not asked again.
  calls = 0;
  const two = await cycle(1_900_000_010);
  assert.deepEqual([two.finalized, two.inBackoff, calls], [0, 1, 0]);
  // After it: retried, and the next backoff doubles.
  const three = await cycle(1_900_000_015);
  assert.deepEqual(three.deferred.map((item) => [item.attempts, item.retryAt]), [[2, 1_900_000_045]]);
  assert.equal(store.get("xitcoin", first).state, "finalized");
  store.close();
});

test("approval backoff doubles from 15 seconds up to 5 minutes", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 50].map(approvalBackoffSeconds), [15, 30, 60, 120, 240, 300, 300]);
});

test("a refund is recorded once, only on a failed transfer, with the vault log that paid it", () => {
  const store = new RelayStore();
  const ref = `0x${"ab".repeat(32)}`;
  store.observe({ sourceChain: "cronos", sourceRef: ref, routeId: "route", blockHeight: 1, blockHash, payload: { amount: "1" } });
  store.transition("cronos", ref, "finalized");
  const refundTx = `0x${"cd".repeat(32)}`;
  const log0 = { logIndex: 0, amount: "1" };
  assert.throws(() => store.recordRefund("cronos", ref, refundTx, log0), /only a failed/);
  store.refuseTransfer("cronos", ref, { code: "amount_out_of_policy" });
  assert.throws(() => store.refuseTransfer("cronos", ref, { code: "amount_out_of_policy" }), /only a finalized/);
  assert.throws(() => store.recordRefund("cronos", ref, "0x1234", log0), /32-byte/);
  assert.throws(() => store.recordRefund("cronos", ref, refundTx), /verified Released log/);
  assert.throws(() => store.recordRefund("cronos", ref, refundTx, { logIndex: 0, amount: "2" }), /deposit amount/);
  assert.equal(store.recordRefund("cronos", ref, refundTx.toUpperCase().replace("0X", "0x"), log0).refund_ref, refundTx);
  assert.equal(store.recordRefund("cronos", ref, refundTx, log0).refund_ref, refundTx);
  assert.throws(() => store.recordRefund("cronos", ref, `0x${"ef".repeat(32)}`, log0), /another refund/);
  // One transaction may refund several deposits, one log each; a log never
  // settles two transfers.
  const failed = (sourceRef) => {
    store.observe({ sourceChain: "cronos", sourceRef, routeId: "route", blockHeight: 1, blockHash, payload: { amount: "1" } });
    store.transition("cronos", sourceRef, "finalized");
    store.refuseTransfer("cronos", sourceRef, { code: "amount_out_of_policy" });
  };
  const other = `0x${"ac".repeat(32)}`, third = `0x${"ad".repeat(32)}`;
  failed(other); failed(third);
  assert.throws(() => store.recordRefund("cronos", other, refundTx, log0), /already recorded for another transfer/);
  assert.equal(store.get("cronos", other).refund_ref, null);
  assert.equal(store.recordRefund("cronos", other, refundTx, { logIndex: 1, amount: "1" }).refund_ref, refundTx);
  assert.equal(store.recordRefund("cronos", third, refundTx, { logIndex: 2, amount: "1" }).refund_ref, refundTx);
  store.close();
});

// Review regression: a unique index on transfers(refund_ref) crashed opening
// a store that already held one refund transaction on several rows.
test("a store with one refund transaction on several legacy rows opens and reports them", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { DatabaseSync } = await import("node:sqlite");
  const dir = await mkdtemp(join(tmpdir(), "xitcoin-store-legacy-refunds-"));
  const path = join(dir, "relay.sqlite");
  try {
    const first = new RelayStore(path);
    for (const sourceRef of ["aa".repeat(32), "bb".repeat(32)]) {
      first.observe({ sourceChain: "cronos", sourceRef, routeId: "route", blockHeight: 1, blockHash, payload: { amount: "3" } });
      first.transition("cronos", sourceRef, "finalized");
      first.refuseTransfer("cronos", sourceRef, { code: "amount_out_of_policy" });
    }
    first.close();
    // A store from before refund records: the same refund on both rows.
    const raw = new DatabaseSync(path);
    raw.exec(`DROP TABLE refunds; UPDATE transfers SET refund_ref = '0x${"cd".repeat(32)}'`);
    raw.close();
    const warnings = [];
    const store = new RelayStore(path, { onWarning: (entry) => warnings.push(entry) });
    assert.deepEqual(warnings, [{ alert: "refund_shared_unverified", severity: "critical", refundRef: `0x${"cd".repeat(32)}`, transfers: 2 }]);
    assert.equal(store.database.prepare("SELECT count(*) AS n FROM refunds").get().n, 2);
    // Verifying one of them attaches its log.
    assert.equal(store.recordRefund("cronos", "aa".repeat(32), `0x${"cd".repeat(32)}`, { logIndex: 4, amount: "3" }).refund_ref, `0x${"cd".repeat(32)}`);
    assert.equal(store.database.prepare("SELECT log_index FROM refunds WHERE source_ref = ?").get("aa".repeat(32)).log_index, 4);
    store.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("one re-issue that fails is reported and never stops the other re-issues", async () => {
  const { approvedTransfer } = await import("./fixtures/durable-adapter.js");
  const { returnExpiredApprovals } = await import("../src/coordinator.js");
  const { TESTNET_ROUTE_ID } = await import("../src/preflight.js");
  const store = new RelayStore();
  const bad = approvedTransfer(store, "cronos", 1, { deadlineUnix: 1_900_000_030 });
  const good = approvedTransfer(store, "cronos", 2, { deadlineUnix: 1_900_000_030 });
  for (const item of [bad, good]) assert.equal(store.requestReissue(item.sourceChain, item.sourceRef, { digest: item.request.digest }), true);
  const build = (transfer, deadlineUnix) => {
    if (transfer.source_ref === bad.sourceRef.toLowerCase()) throw new Error("corrupt row");
    return buildTransferApprovalRequest({ transfer: { ...transfer, state: "finalized" },
      routeId: XITCOIN_TESTNET_ROUTE_ID, cronosRouteId: TESTNET_ROUTE_ID, cronosChainId: 338, cronosVault: "0x1c94273C0b199b139D82da3786C9eCbE189D5919",
      xitcoinChainId: "xitcoin-testnet-pq-1", signerSetVersion: 1, deadlineUnix });
  };
  const result = await returnExpiredApprovals({ store, build, nowUnix: 1_900_000_500, windowSeconds: 600,
    verifyRetired: async () => ({ retired: true }) });
  assert.equal(result.returned, 1);
  assert.deepEqual(result.failed, [{ sourceChain: bad.sourceChain, sourceRef: bad.sourceRef.toLowerCase(), code: "reissue_request_invalid" }]);
  assert.equal(store.get(good.sourceChain, good.sourceRef).state, "finalized");
  assert.equal(store.get(bad.sourceChain, bad.sourceRef).state, "approved");
  // A request that no longer matches the persisted source event, and a
  // verifier failing with a secret in its message: distinct stable codes only.
  const third = approvedTransfer(store, "cronos", 3, { deadlineUnix: 1_900_000_030 });
  assert.equal(store.requestReissue(third.sourceChain, third.sourceRef, { digest: third.request.digest }), true);
  const changed = (transfer, deadlineUnix) => buildTransferApprovalRequest({
    transfer: { ...transfer, state: "finalized", payload: JSON.stringify({ ...JSON.parse(transfer.payload), amount: "11" }) },
    routeId: XITCOIN_TESTNET_ROUTE_ID, cronosRouteId: TESTNET_ROUTE_ID, cronosChainId: 338, cronosVault: "0x1c94273C0b199b139D82da3786C9eCbE189D5919",
    xitcoinChainId: "xitcoin-testnet-pq-1", signerSetVersion: 1, deadlineUnix });
  const mismatch = await returnExpiredApprovals({ store, build: changed, nowUnix: 1_900_000_500, windowSeconds: 600, verifyRetired: async () => ({ retired: true }) });
  assert.ok(mismatch.failed.some((item) => item.sourceRef === third.sourceRef.toLowerCase() && item.code === "reissue_source_mismatch"));
  const leaky = await returnExpiredApprovals({ store, build: (transfer, deadlineUnix) => buildTransferApprovalRequest({ transfer: { ...transfer, state: "finalized" },
    routeId: XITCOIN_TESTNET_ROUTE_ID, cronosRouteId: TESTNET_ROUTE_ID, cronosChainId: 338, cronosVault: "0x1c94273C0b199b139D82da3786C9eCbE189D5919",
    xitcoinChainId: "xitcoin-testnet-pq-1", signerSetVersion: 1, deadlineUnix }),
    nowUnix: 1_900_000_500, windowSeconds: 600, verifyRetired: async () => { throw new Error("https://user:secret@rpc.example failed"); } });
  assert.deepEqual(leaky.failed.map((item) => item.code), ["reissue_retirement_failed", "reissue_retirement_failed"]);
  assert.doesNotMatch(JSON.stringify(leaky), /secret/);
  store.close();
});
