// Accounting reconciliation between the Cronos vault and the Xitcoin bridge
// module. It only reads and reports. It holds no key, builds no transaction
// and cannot pause anything by itself: a deficit raises an alert and, in
// "request_pause" mode, hands a structured pause request to an injected hook
// (for example paging the guardian operator). The guardian pause itself is a
// separate, manual, guardian-signed action on each chain.
//
// Invariant (all amounts in atomic units, read at finalized heights):
//
//   vaultLocked = chainOutstanding + lockedNotMinted + burnedNotReleased
//               + refundPending + unscannedDeposits + surplus
//
// Every term but `surplus` is owed by the vault and is tracked explicitly:
// lockedNotMinted:   Cronos deposits observed by the relayer that are still in
//                    flight (observed, finalized, approved or submitted), at
//                    or below the Cronos height read.
// burnedNotReleased: Xitcoin burns still in flight towards Cronos.
// refundPending:     failed transfers (a deposit that can never mint, a burn
//                    that can never be released) whose reviewed refund is not
//                    recorded yet (RelayStore `refund_ref`): still owed.
// unscannedDeposits: deposits in Cronos blocks above the coordinator's
//                    checkpoint, up to the height read: locked, not yet seen.
// surplus:           only tokens sent to the vault outside deposit().
//
// The backing of the minted supply is what remains after every owed term:
// vaultLocked - (lockedNotMinted + burnedNotReleased + refundPending +
// unscannedDeposits). Below chainOutstanding it is a deficit (critical), even
// when the vault's total is higher than the outstanding supply: a refund
// pending or an unscanned deposit can never hide an unbacked mint. A positive
// difference (surplus) is reported as a warning only.

export const RECONCILER_MODES = Object.freeze(["dry_run", "request_pause"]);

function amount(value, label) {
  if (typeof value === "bigint") {
    if (value < 0n) throw new Error(`${label} must not be negative`);
    return value;
  }
  const text = String(value ?? "");
  if (!/^(0|[1-9][0-9]*)$/.test(text)) throw new Error(`${label} must be a non-negative integer`);
  return BigInt(text);
}

// Interface for the read-only data a reconciliation needs. Implementations
// must read both chains at finalized heights and must never sign or send;
// src/reconciler-sources.js implements it on the bounded quorum transports.
export class ReconciliationSource {
  /** @returns {Promise<{ amount: bigint|string, height: number }>} asset balance of the vault */
  async vaultLocked() { throw new Error("vaultLocked must be implemented"); }
  /** @returns {Promise<{ amount: bigint|string, height: number, dailyUsage?: object }>} bridge outstanding_amount */
  async chainOutstanding() { throw new Error("chainOutstanding must be implemented"); }
  /**
   * @param {{ cronosHeight: number }} at the Cronos height the vault was read at
   * @returns {Promise<{ lockedNotMinted: bigint|string, burnedNotReleased: bigint|string,
   *   refundPending?: bigint|string, unscannedDeposits?: bigint|string }>}
   */
  async inFlight() { throw new Error("inFlight must be implemented"); }
}

// The Xitcoin bridge module stores outstanding_amount at store key 0x07 as an
// unsigned big-endian integer (pos-chain x/bridge/types/keys.go). This is the
// ABCI query a chain adapter performs (`xitcoind query bridge route` prints the
// same value).
export const XITCOIN_OUTSTANDING_QUERY = Object.freeze({ path: "/store/bridge/key", data: "0x07" });

export function decodeOutstandingAmount(value) {
  const bytes = value == null ? Buffer.alloc(0) : typeof value === "string" ? Buffer.from(value, "base64") : Buffer.from(value);
  if (bytes.length > 32) throw new Error("outstanding amount exceeds 256 bits");
  return bytes.length === 0 ? 0n : BigInt(`0x${bytes.toString("hex")}`);
}

// In-flight and refund-pending totals from the coordinator store. Inbound rows
// are keyed by the Cronos depositId, outbound rows by the Xitcoin burn request
// ID. A Cronos row above `cronosHeight` (the height the vault was read at) is
// not in that balance yet and is left out. Failed rows are owed until their
// refund is recorded.
export function inFlightFromStore(store, { cronosHeight = null } = {}) {
  if (cronosHeight !== null && (!Number.isSafeInteger(cronosHeight) || cronosHeight < 0)) throw new Error("invalid Cronos height");
  let lockedNotMinted = 0n;
  let burnedNotReleased = 0n;
  let refundPending = 0n;
  let unreviewedFailed = 0n;
  let unreviewedFailedCount = 0;
  // Transfers not finished yet, by source chain: how many, and when the
  // oldest was first observed (a stuck transfer keeps the accounting balanced,
  // so only its age shows it).
  const unfinished = { cronos: { count: 0, oldestUnix: null }, xitcoin: { count: 0, oldestUnix: null } };
  const columns = new Set(store.database.prepare("PRAGMA table_info(transfers)").all().map((column) => column.name));
  const refund = columns.has("refund_ref") ? "refund_ref" : "NULL";
  const review = columns.has("refund_review") ? "refund_review" : "NULL";
  const since = columns.has("observed_at") ? "COALESCE(observed_at, updated_at)" : "updated_at";
  const rows = store.database.prepare(
    `SELECT source_chain, state, block_height, payload, error, ${since} AS since, ${refund} AS refund_ref, ${review} AS refund_review
     FROM transfers WHERE state NOT IN ('completed', 'reorged')`,
  ).all();
  for (const row of rows) {
    const value = amount(JSON.parse(row.payload).amount, "stored transfer amount");
    if (!["cronos", "xitcoin"].includes(row.source_chain)) throw new Error("unknown source chain in store");
    if (row.source_chain === "cronos" && cronosHeight !== null && row.block_height > cronosHeight) continue;
    if (row.state === "failed") {
      if (row.refund_ref !== null) continue;
      // Fail-safe: every failed row without a refund is owed. One from before
      // refusal codes that no operator reviewed yet is also reported (a
      // warning every round) so it is checked before request_pause is on.
      refundPending += value;
      if (row.refund_review !== "owed" && !refusedCode(row.error)) { unreviewedFailed += value; unreviewedFailedCount += 1; }
      continue;
    }
    if (row.source_chain === "cronos") lockedNotMinted += value;
    else burnedNotReleased += value;
    const side = unfinished[row.source_chain];
    side.count += 1;
    if (side.oldestUnix === null || row.since < side.oldestUnix) side.oldestUnix = row.since;
  }
  const checkpoint = store.database.prepare("SELECT block_height FROM checkpoints WHERE source_chain = 'cronos'").get();
  return Object.freeze({ lockedNotMinted, burnedNotReleased, refundPending, unreviewedFailed, unreviewedFailedCount,
    unfinished: Object.freeze({ cronos: Object.freeze(unfinished.cronos), xitcoin: Object.freeze(unfinished.xitcoin) }),
    cronosCheckpoint: checkpoint ? checkpoint.block_height : null });
}

function refusedCode(error) {
  try {
    const value = JSON.parse(String(error ?? ""));
    return value && typeof value === "object" && typeof value.refused === "string";
  } catch { return false; }
}

export function reconcile({ vaultLocked, chainOutstanding, lockedNotMinted, burnedNotReleased, refundPending = 0n,
  unscannedDeposits = 0n, tolerance = 0n }) {
  const locked = amount(vaultLocked, "vault locked amount");
  const outstanding = amount(chainOutstanding, "chain outstanding amount");
  const pendingIn = amount(lockedNotMinted, "locked-not-minted amount");
  const pendingOut = amount(burnedNotReleased, "burned-not-released amount");
  const refunds = amount(refundPending, "refund-pending amount");
  const unscanned = amount(unscannedDeposits, "unscanned deposit amount");
  const allowed = amount(tolerance, "tolerance");
  const owedOutsideSupply = pendingIn + pendingOut + refunds + unscanned;
  const expected = outstanding + owedOutsideSupply;
  const difference = locked - expected;
  let status = "ok";
  if (difference < -allowed) status = "deficit";
  else if (difference > allowed) status = "surplus";
  return Object.freeze({
    status,
    vaultLocked: locked.toString(),
    chainOutstanding: outstanding.toString(),
    lockedNotMinted: pendingIn.toString(),
    burnedNotReleased: pendingOut.toString(),
    refundPending: refunds.toString(),
    unscannedDeposits: unscanned.toString(),
    // What backs the minted supply once every other owed amount is set aside.
    supplyBacking: (locked - owedOutsideSupply).toString(),
    expectedLocked: expected.toString(),
    difference: difference.toString(),
    tolerance: allowed.toString(),
  });
}

const READ_FAILURES = Object.freeze({
  unavailable: Object.freeze({ severity: "warning", kind: "reconciliation_unavailable" }),
  disagreement: Object.freeze({ severity: "critical", kind: "reconciliation_disagreement" }),
  identity_mismatch: Object.freeze({ severity: "critical", kind: "reconciliation_identity_mismatch" }),
});

function readFailure(error) {
  return error?.name === "ReconciliationReadError" && Object.hasOwn(READ_FAILURES, error.kind) ? error.kind : "unavailable";
}

function reasonOf(error) {
  if (error?.name === "ReconciliationReadError" && typeof error.code === "string") return error.code;
  return String(error?.message ?? error).slice(0, 200);
}

// Directions whose oldest unfinished transfer is older than the threshold.
function stalledTransfers(unfinished, nowUnix, afterSeconds) {
  if (!unfinished) return [];
  return ["cronos", "xitcoin"].flatMap((source) => {
    const { count, oldestUnix } = unfinished[source];
    if (oldestUnix === null || nowUnix - oldestUnix < afterSeconds) return [];
    return [Object.freeze({ source, count, oldestSeconds: nowUnix - oldestUnix })];
  });
}

function dailyUsage(value) {
  return Object.freeze({ utcDay: String(value.utcDay), usedAmount: amount(value.usedAmount, "daily used amount").toString(),
    dailyLimit: amount(value.dailyLimit, "daily limit").toString(), remainingAmount: amount(value.remainingAmount, "daily remaining amount").toString() });
}

export class Reconciler {
  constructor({ source, alert, requestPause, mode = "dry_run", tolerance = 0n, confirmations = 2, blindRounds = 10,
    stalledAfterSeconds = 3_600 } = {}) {
    if (!source || typeof source.vaultLocked !== "function" || typeof source.chainOutstanding !== "function"
        || typeof source.inFlight !== "function") throw new Error("reconciliation source is required");
    if (typeof alert !== "function") throw new Error("alert sink is required");
    if (!RECONCILER_MODES.includes(mode)) throw new Error("reconciler mode must be dry_run or request_pause");
    if (mode === "request_pause" && typeof requestPause !== "function") throw new Error("pause request hook is required");
    const rounds = Number(confirmations);
    if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > 100) throw new Error("confirmations must be between 1 and 100");
    this.source = source;
    this.alert = alert;
    this.requestPause = requestPause;
    this.mode = mode;
    this.tolerance = amount(tolerance, "tolerance");
    this.confirmations = rounds;
    if (!Number.isSafeInteger(blindRounds) || blindRounds < 1 || blindRounds > 1_000) throw new Error("blind rounds must be between 1 and 1000");
    // Rounds in a row without a reading: a reconciler that cannot see is not
    // evidence of health either, so a long streak is critical.
    this.blindRounds = blindRounds;
    if (!Number.isSafeInteger(stalledAfterSeconds) || stalledAfterSeconds < 60 || stalledAfterSeconds > 2_592_000) throw new Error("stalled threshold is invalid");
    this.stalledAfterSeconds = stalledAfterSeconds;
    this.unreadableRounds = 0;
    this.consecutiveDeficits = 0;
    this.healthyRounds = 0;
    this.pauseRequested = false;
  }

  async runOnce({ nowUnix = Math.floor(Date.now() / 1000) } = {}) {
    let report;
    let unreviewed = null;
    let stalled = [];
    try {
      const [vault, chain] = await Promise.all([this.source.vaultLocked(), this.source.chainOutstanding()]);
      const pending = await this.source.inFlight({ cronosHeight: vault.height });
      report = reconcile({
        vaultLocked: vault.amount, chainOutstanding: chain.amount,
        lockedNotMinted: pending.lockedNotMinted, burnedNotReleased: pending.burnedNotReleased,
        refundPending: pending.refundPending ?? 0n, unscannedDeposits: pending.unscannedDeposits ?? 0n,
        tolerance: this.tolerance,
      });
      unreviewed = Number(pending.unreviewedFailedCount ?? 0) > 0
        ? Object.freeze({ count: Number(pending.unreviewedFailedCount), amount: amount(pending.unreviewedFailed ?? 0n, "unreviewed failed amount").toString() })
        : null;
      stalled = stalledTransfers(pending.unfinished, nowUnix, this.stalledAfterSeconds);
      report = Object.freeze({ ...report, stalled: Object.freeze(stalled), cronosHeight: vault.height, xitcoinHeight: chain.height,
        ...(unreviewed ? { unreviewedFailed: unreviewed } : {}),
        ...(chain.dailyUsage ? { xitcoinDailyUsage: dailyUsage(chain.dailyUsage) } : {}), checkedAt: nowUnix });
    } catch (error) {
      // An unreadable chain is not evidence of a mismatch, but it is not
      // evidence of health either: alert, keep the deficit counter unchanged.
      // Origins that disagree about a pinned height, or a vault or route that
      // is not the pinned one, are critical but still never count as a
      // deficit and never request a pause (src/reconciler-sources.js).
      const event = Object.freeze({ ...READ_FAILURES[readFailure(error)], reason: reasonOf(error), checkedAt: nowUnix });
      await this.alert(event);
      this.unreadableRounds += 1;
      if (this.unreadableRounds % this.blindRounds === 0) {
        await this.alert(Object.freeze({ severity: "critical", kind: "reconciler_blind", rounds: this.unreadableRounds,
          reason: event.reason, checkedAt: nowUnix }));
      }
      return event;
    }

    this.unreadableRounds = 0;
    // Failed transfers from before refusal codes are counted as owed and
    // reported each round until an operator reviews them (OPERATIONS.md,
    // `relay-store-cli list-failed`).
    if (unreviewed) await this.alert(Object.freeze({ severity: "warning", kind: "reconciliation_failed_unreviewed", ...unreviewed, checkedAt: nowUnix }));
    // Owed amounts stay balanced while a transfer is stuck, whatever its age:
    // each direction with one older than the threshold is reported each round.
    for (const item of stalled) await this.alert(Object.freeze({ severity: "critical", kind: "transfers_stalled", ...item, checkedAt: nowUnix }));
    // A deficit count resets only after `confirmations` healthy rounds in a
    // row: a deficit that comes and goes still reaches the pause request.
    if (report.status !== "deficit") {
      this.healthyRounds += 1;
      if (this.healthyRounds >= this.confirmations) {
        this.consecutiveDeficits = 0;
        this.pauseRequested = false;
      }
      if (report.status === "surplus") await this.alert(Object.freeze({ severity: "warning", kind: "reconciliation_surplus", report }));
      return report;
    }

    this.healthyRounds = 0;
    this.consecutiveDeficits += 1;
    await this.alert(Object.freeze({ severity: "critical", kind: "reconciliation_deficit", consecutive: this.consecutiveDeficits, report }));
    if (this.consecutiveDeficits >= this.confirmations && !this.pauseRequested) {
      const request = Object.freeze({ action: "guardian_pause", reason: "reconciliation_deficit", report });
      if (this.mode === "request_pause") {
        await this.requestPause(request);
        await this.alert(Object.freeze({ severity: "critical", kind: "pause_requested", request }));
      } else {
        await this.alert(Object.freeze({ severity: "critical", kind: "pause_request_dry_run", request }));
      }
      this.pauseRequested = true;
    }
    return report;
  }
}
