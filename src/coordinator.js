import { FinalityViolation, RangeNotFinalized } from "./watchers.js";
import { RetirementUnproven } from "./approval-retirement.js";
import {
  APPROVAL_REISSUE_GRACE_SECONDS,
  approvalContentHash,
  approvalSourceKey,
  buildApprovalRequest,
  ApprovalQuorumError,
  collectApprovalQuorum,
} from "./approvals.js";
import { DIRECTION_INBOUND, DIRECTION_OUTBOUND, normalizeBytes32, validateChainId, validateRouteId } from "./protocol.js";
import { isPermanentRefusal, refusalCodeOf } from "./refusals.js";
import { authorizeSignerRequest, createSignerPolicy } from "./signer-service.js";
export { submitApprovedTransfer } from "./submission.js";

function height(value, label) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) throw new Error(`${label} must be a non-negative safe integer`);
  return number;
}

function positiveInteger(value, label) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`${label} must be a positive safe integer`);
  return number;
}

function payloadOf(transfer) {
  try {
    const payload = typeof transfer.payload === "string" ? JSON.parse(transfer.payload) : transfer.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error();
    return payload;
  } catch {
    throw new Error("stored transfer payload is invalid");
  }
}

function sourceEvidence(transfer) {
  const transactionHash = normalizeBytes32(transfer.transaction_hash);
  return Object.freeze({
    blockHeight: positiveInteger(transfer.block_height, "source block height"),
    blockHash: normalizeBytes32(transfer.block_hash),
    transactionHash,
    eventIndex: positiveInteger(Number(transfer.event_index) + 1, "source event index offset") - 1,
  });
}

function storedSourceRef(value) {
  const text = String(value);
  return normalizeBytes32(text.startsWith("0x") ? text : `0x${text}`);
}

export function buildTransferApprovalRequest({
  transfer,
  routeId,
  cronosRouteId,
  cronosChainId,
  cronosVault,
  xitcoinChainId,
  signerSetVersion = 1,
  deadlineUnix,
}) {
  if (!transfer || transfer.state !== "finalized") throw new Error("a finalized transfer is required");
  const canonicalRouteId = validateRouteId(routeId);
  const chainId = positiveInteger(cronosChainId, "Cronos chain ID");
  const deadline = positiveInteger(deadlineUnix, "approval deadline");
  const payload = payloadOf(transfer);
  const evidence = sourceEvidence(transfer);

  if (transfer.source_chain === "cronos") {
    if (normalizeBytes32(transfer.route_id) !== normalizeBytes32(cronosRouteId)) throw new Error("Cronos route mapping mismatch");
    const sourceRef = normalizeBytes32(payload.depositId);
    if (sourceRef !== storedSourceRef(transfer.source_ref)) throw new Error("Cronos source reference mismatch");
    return buildApprovalRequest({ direction: DIRECTION_INBOUND, payload: {
      destinationChainId: validateChainId(xitcoinChainId),
      routeId: canonicalRouteId,
      sourceChainId: String(chainId),
      sourceRef,
      nonce: String(payload.nonce),
      destination: String(payload.destination),
      amount: String(payload.amount),
      deadlineUnix: deadline,
      sourceEvidence: evidence,
    } });
  }

  if (transfer.source_chain === "xitcoin") {
    if (String(transfer.route_id) !== canonicalRouteId) throw new Error("Xitcoin route mapping mismatch");
    const sourceBurnId = normalizeBytes32(payload.requestId);
    if (sourceBurnId !== storedSourceRef(transfer.source_ref)) throw new Error("Xitcoin source reference mismatch");
    return buildApprovalRequest({ direction: DIRECTION_OUTBOUND, payload: {
      routeId: canonicalRouteId,
      chainId,
      vault: cronosVault,
      sourceBurnId,
      recipient: String(payload.destination),
      amount: String(payload.amount),
      signerSetVersion: positiveInteger(signerSetVersion, "signer set version"),
      deadline,
      sourceEvidence: evidence,
    } });
  }

  throw new Error("unsupported source chain");
}

export async function approveFinalizedTransfer({
  store,
  sourceChain,
  sourceRef,
  request,
  clients,
  authorizedSigners,
  threshold = 2,
  nowUnix,
}) {
  if (!store || !sourceChain || !sourceRef) throw new Error("store and source transfer are required");
  const transfer = store.get(sourceChain, sourceRef);
  if (!transfer) throw new Error("transfer not found");
  if (transfer.state === "approved") {
    return { transfer, approvals: store.approvals(sourceChain, sourceRef), idempotent: true };
  }
  if (transfer.state !== "finalized") throw new Error("only finalized transfers may be approved");
  const canonicalRequest = buildApprovalRequest(request);
  const persistedRequest = store.persistApprovalRequest(sourceChain, sourceRef, canonicalRequest);
  // A re-issued request goes to every signer with its explicit declaration.
  const approvals = await collectApprovalQuorum({
    clients, request: persistedRequest, authorizedSigners, threshold, nowUnix, reissue: store.approvalReissue(sourceChain, sourceRef),
  });
  for (const approval of approvals) store.recordApproval(sourceChain, sourceRef, approval);
  const approved = store.transition(sourceChain, sourceRef, "approved");
  return { transfer: approved, approvals: store.approvals(sourceChain, sourceRef), idempotent: false };
}

// Returns the request to use for a finalized transfer this cycle, or the
// reason it waits ({ wait: code }). A persisted request is never replaced
// while valid and never reused after expiry. An expired one is re-issued with
// a new deadline for the same source event (same source key and content) only
// after the re-issue grace by the local clock AND after `verifyRetired` proved
// on the destination that it can never be used (approval-retirement.js).
export async function currentApprovalRequest({ store, transfer, build, nowUnix, windowSeconds,
  graceSeconds = APPROVAL_REISSUE_GRACE_SECONDS, verifyRetired }) {
  const persisted = store.approvalRequest(transfer.source_chain, transfer.source_ref);
  if (!persisted) return { request: build(nowUnix + windowSeconds) };
  if (persisted.deadlineUnix >= nowUnix) return { request: persisted };
  if (persisted.deadlineUnix + graceSeconds >= nowUnix) return { wait: "approval_reissue_grace" };
  const next = build(nowUnix + windowSeconds);
  if (approvalSourceKey(next) !== approvalSourceKey(persisted)
      || approvalContentHash(next) !== approvalContentHash(persisted)) {
    throw new Error("re-issued approval request does not match the persisted source event");
  }
  const retired = await retirement(verifyRetired, next, persisted.deadlineUnix);
  if (retired.wait) return retired;
  return { request: store.reissueApprovalRequest(transfer.source_chain, transfer.source_ref, persisted, next, { nowUnix }) };
}

async function retirement(verifyRetired, request, previousDeadlineUnix) {
  if (typeof verifyRetired !== "function") return { wait: "retirement_verifier_missing" };
  try {
    await verifyRetired({ request, previousDeadlineUnix });
    return { retired: true };
  } catch (error) {
    if (error instanceof RetirementUnproven) return { wait: error.code };
    throw error;
  }
}

// Approved or submitted transfers whose destination submitter gave up their
// expired approval (RelayStore `requestReissue`: it will never send it and
// holds no other transaction for it). After the re-issue grace and a
// destination proof that the approval can never be used, each returns to
// `finalized` with a re-issued request for the same source event, and is
// approved again through the normal path. A rejected transfer (for example an
// invalid recipient) never asks for this: it stays rejected.
// When the proof finds the replay key already used (`transfer_processed`, for
// example leaked signatures used before the deadline), the transfer is never
// re-issued: it is flagged for its destination submitter, which completes it
// from the verified release by that other transaction (released elsewhere).
function reissueError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

// The error's own stable code (lowercase words, at most 64 characters), or
// the given fallback.
function reissueCode(error, fallback) {
  try {
    const descriptor = error && typeof error === "object" ? Object.getOwnPropertyDescriptor(error, "code") : undefined;
    const value = descriptor && "value" in descriptor ? descriptor.value : undefined;
    return typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : fallback;
  } catch { return fallback; }
}

export async function returnExpiredApprovals({ store, build, nowUnix, windowSeconds, graceSeconds = APPROVAL_REISSUE_GRACE_SECONDS,
  verifyRetired, limit = 100 }) {
  let returned = 0, processed = 0;
  const waiting = [];
  const failed = [];
  // Each re-issue stands alone: one that fails (a mismatching persisted
  // request, a store conflict, an unexpected verifier error) is reported with
  // a stable code and never stops the others or the approval cycle.
  for (const transfer of store.reissueRequests({ limit })) {
    try {
      if (transfer.processed_elsewhere !== null) { waiting.push("awaiting_release_elsewhere"); continue; }
      const previous = store.approvalRequest(transfer.source_chain, transfer.source_ref);
      if (!previous || previous.deadlineUnix + graceSeconds >= nowUnix) { waiting.push("approval_reissue_grace"); continue; }
      let next;
      try { next = build(transfer, nowUnix + windowSeconds); } catch { throw reissueError("reissue_request_invalid"); }
      if (approvalSourceKey(next) !== approvalSourceKey(previous) || approvalContentHash(next) !== approvalContentHash(previous)) {
        throw reissueError("reissue_source_mismatch");
      }
      let retired;
      try { retired = await retirement(verifyRetired, next, previous.deadlineUnix); } catch (error) { throw reissueError(reissueCode(error, "reissue_retirement_failed")); }
      if (retired.wait === "transfer_processed") {
        if (store.markProcessedElsewhere(transfer.source_chain, transfer.source_ref, { digest: previous.digest })) processed += 1;
      }
      if (retired.wait) { waiting.push(retired.wait); continue; }
      try { store.returnForReissue(transfer.source_chain, transfer.source_ref, previous, next, { nowUnix }); } catch { throw reissueError("reissue_store_conflict"); }
      returned += 1;
    } catch (error) {
      // Only a stable code leaves: never the error's message.
      const code = reissueCode(error, "reissue_failed");
      waiting.push("reissue_failed");
      failed.push(Object.freeze({ sourceChain: transfer.source_chain, sourceRef: transfer.source_ref, code }));
    }
  }
  return Object.freeze({ returned, processedElsewhere: processed, waiting: Object.freeze(waiting), failed: Object.freeze(failed) });
}

export async function scanFinalizedBatch({ watcher, store, sourceChain, startHeight = 1, maxBatch = 100 }) {
  if (!watcher || !store || !sourceChain) throw new Error("watcher, store and source chain are required");
  const first = height(startHeight, "start height");
  const batch = height(maxBatch, "maximum batch");
  if (batch < 1) throw new Error("maximum batch must be positive");
  const checkpoint = store.checkpoint(sourceChain);
  const from = checkpoint ? checkpoint.block_height + 1 : first;
  const finalized = height(await watcher.latestFinalizedHeight(), "finalized height");
  if (from > finalized) return { from, to: finalized, observed: 0, idle: true };
  const to = Math.min(finalized, from + batch - 1);
  let events;
  try { events = await watcher.events(from, to); } catch (error) {
    // The source went back below this range since its height was read: no
    // event was taken and the checkpoint does not move, so this is a wait.
    if (error instanceof RangeNotFinalized) return { from, to: from - 1, observed: 0, idle: true };
    throw error;
  }
  for (const record of events) {
    if (record.sourceChain !== sourceChain) throw new FinalityViolation("watcher returned the wrong source chain");
    await watcher.verifyCanonicalEvent(record);
  }
  const canonical = await watcher.canonicalBlock(to);
  if (Number(canonical.height ?? canonical.number) !== to) {
    throw new FinalityViolation("checkpoint block height mismatch");
  }
  // The rows of the range and its checkpoint are written in one transaction:
  // a crash never leaves rows above the checkpoint (the reconciler counts the
  // vault's deposits above the checkpoint as unscanned).
  store.commitScan(sourceChain, events, to, canonical.hash);
  return { from, to, observed: events.length, idle: false };
}

// Backoff after a failed approval round that may clear by itself: 15 s,
// doubling, at most 5 minutes. Only that transfer waits.
export const APPROVAL_BACKOFF_BASE_SECONDS = 15;
export const APPROVAL_BACKOFF_MAX_SECONDS = 300;

export function approvalBackoffSeconds(attempts) {
  const count = Math.max(1, Math.min(Number.isSafeInteger(attempts) ? attempts : 1, 16));
  return Math.min(APPROVAL_BACKOFF_BASE_SECONDS * 2 ** (count - 1), APPROVAL_BACKOFF_MAX_SECONDS);
}

// One failed transfer, by stable code only. Permanent: the coordinator's own
// policy check (the signers' rules) or enough signer refusals under a
// permanent rule that no quorum is possible. Everything else is retried.
function approvalFailure(error) {
  const refusal = refusalCodeOf(error);
  if (refusal) return Object.freeze({ permanent: isPermanentRefusal(refusal), code: refusal });
  if (error instanceof ApprovalQuorumError) return Object.freeze({ permanent: error.permanent, code: error.reason });
  return Object.freeze({ permanent: false, code: "approval_failed" });
}

export async function runApprovalOnlyCycle({
  store,
  cronosWatcher,
  xitcoinWatcher,
  clients,
  authorizedSigners,
  routeId,
  cronosRouteId,
  cronosChainId,
  cronosVault,
  xitcoinChainId,
  maximumAmount,
  signerSetVersion = 1,
  approvalWindowSeconds = 300,
  nowUnix = Math.floor(Date.now() / 1000),
  startHeights = { cronos: 1, xitcoin: 1 },
  // Per chain: a Cronos range is one log query, an Xitcoin range is read block
  // by block. A shared limit would keep the scan slower than Cronos itself.
  maxBatches = { cronos: 500, xitcoin: 100 },
  maximumApprovals = 100,
  verifyRetired,
}) {
  if (!store || !cronosWatcher || !xitcoinWatcher) throw new Error("approval-only coordinator dependencies are required");
  const now = height(nowUnix, "current time");
  const window = positiveInteger(approvalWindowSeconds, "approval window");
  const limit = positiveInteger(maximumApprovals, "maximum approvals per cycle");
  if (window > 900) throw new Error("approval window exceeds coordinator limit");
  if (limit > 100) throw new Error("approval cycle exceeds bounded transfer limit");
  // The signers' own policy (signer-service.js), with the same pinned route,
  // chains, vault and amount ceiling: a transfer it refuses is never sent.
  const policy = createSignerPolicy({ routeIds: [validateRouteId(routeId)], cronosChainIds: [cronosChainId],
    xitcoinChainIds: [xitcoinChainId], cronosVaults: [cronosVault], maximumAmount, maximumDeadlineSeconds: window });

  const scans = {
    cronos: await scanFinalizedBatch({ watcher: cronosWatcher, store, sourceChain: "cronos", startHeight: startHeights.cronos, maxBatch: maxBatches.cronos }),
    xitcoin: await scanFinalizedBatch({ watcher: xitcoinWatcher, store, sourceChain: "xitcoin", startHeight: startHeights.xitcoin, maxBatch: maxBatches.xitcoin }),
  };
  const build = (transfer, deadlineUnix) => buildTransferApprovalRequest({ transfer: { ...transfer, state: "finalized" },
    routeId, cronosRouteId, cronosChainId, cronosVault, xitcoinChainId, signerSetVersion, deadlineUnix });
  const returns = await returnExpiredApprovals({ store, build, nowUnix: now, windowSeconds: window, verifyRetired, limit });
  const finalized = store.approvalCandidates({ nowUnix: now, limit });
  const results = [];
  const refused = [];
  const deferred = [];
  const reissueWaiting = [...returns.waiting];
  let waiting = 0;
  // Each transfer stands alone: a refusal or a failure is recorded on its own
  // row and never stops the transfers behind it.
  for (const transfer of finalized) {
    const where = Object.freeze({ sourceChain: transfer.source_chain, sourceRef: transfer.source_ref });
    try {
      const current = await currentApprovalRequest({
        store, transfer, nowUnix: now, windowSeconds: window, verifyRetired,
        build: (deadlineUnix) => build(transfer, deadlineUnix),
      });
      if (current.wait) { waiting += 1; reissueWaiting.push(current.wait); continue; }
      const request = authorizeSignerRequest({ request: current.request, policy, nowUnix: now });
      results.push(await approveFinalizedTransfer({
        store,
        sourceChain: transfer.source_chain,
        sourceRef: transfer.source_ref,
        request,
        clients,
        authorizedSigners,
        threshold: 2,
        nowUnix: now,
      }));
    } catch (error) {
      const failure = approvalFailure(error);
      // A transfer that left `finalized` meanwhile has nothing to record.
      if (store.get(transfer.source_chain, transfer.source_ref)?.state !== "finalized") continue;
      if (failure.permanent) {
        store.refuseTransfer(transfer.source_chain, transfer.source_ref, { code: failure.code });
        refused.push(Object.freeze({ ...where, code: failure.code }));
      } else {
        const attempts = (Number(transfer.approval_attempts) || 0) + 1;
        const retryAt = now + approvalBackoffSeconds(attempts);
        store.deferApproval(transfer.source_chain, transfer.source_ref, { code: failure.code, retryAt });
        deferred.push(Object.freeze({ ...where, code: failure.code, attempts, retryAt,
          ...(error instanceof ApprovalQuorumError ? { refusals: error.refusals } : {}) }));
      }
    }
  }
  return Object.freeze({
    mode: "approval_only",
    scans: Object.freeze(scans),
    finalized: finalized.length,
    approved: results.length,
    refused: Object.freeze(refused),
    deferred: Object.freeze(deferred),
    inBackoff: store.approvalBackoffCount({ nowUnix: now }),
    awaitingReissue: waiting,
    returnedForReissue: returns.returned,
    processedElsewhere: returns.processedElsewhere,
    reissueWaiting: Object.freeze(reissueWaiting),
    reissueFailed: returns.failed,
    submissions: 0,
  });
}
