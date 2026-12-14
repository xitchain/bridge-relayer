import { existsSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { approvalContentHash, approvalSourceKey, buildApprovalRequest, reissueDeclaration } from "./approvals.js";

export const STATES = Object.freeze([
  "observed", "finalized", "approved", "submitted", "completed", "failed", "reorged",
]);

const progress = new Map(STATES.map((state, index) => [state, index]));

// The coordinator and the Cronos submitter both write this database. Lock
// contention waits for a bounded interval, then fails with SQLITE_BUSY, which
// callers must treat as a temporary condition (see isRelayStoreBusy).
export const RELAY_STORE_BUSY_TIMEOUT_MS = 5_000;

export function isRelayStoreBusy(error) {
  try {
    if (!error || typeof error !== "object") return false;
    const descriptor = Object.getOwnPropertyDescriptor(error, "errcode");
    const errcode = descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
    return Number.isSafeInteger(errcode) && [5, 6].includes(errcode & 0xff); // SQLITE_BUSY, SQLITE_LOCKED
  } catch { return false; }
}

// A re-issue pair: `next` spends the same source event with the same content
// as the expired `previous`, with a strictly later deadline that has not
// passed, and a new digest.
function reissuePair(previous, next, nowUnix) {
  if (!next || typeof next !== "object" || Array.isArray(next) || JSON.stringify(next).length > 65_536) {
    throw new Error("invalid approval request");
  }
  if (!Number.isSafeInteger(previous?.deadlineUnix) || !Number.isSafeInteger(next.deadlineUnix)
      || previous.deadlineUnix >= nowUnix || next.deadlineUnix <= nowUnix || next.deadlineUnix <= previous.deadlineUnix) {
    throw new Error("only an expired approval request may be re-issued with a later deadline");
  }
  let same;
  try {
    const before = buildApprovalRequest(previous), after = buildApprovalRequest(next);
    same = before.digest === previous.digest && after.digest === next.digest && before.digest !== after.digest
      && approvalSourceKey(before) === approvalSourceKey(after) && approvalContentHash(before) === approvalContentHash(after);
  } catch { same = false; }
  if (!same) throw new Error("re-issued approval request does not match the persisted source event");
  return { previousEncoded: JSON.stringify(previous), nextEncoded: JSON.stringify(next),
    declaration: reissueDeclaration({ previousDigest: previous.digest, previousDeadlineUnix: previous.deadlineUnix }) };
}

function reissueMarker(value) {
  const digest = String(value?.digest ?? "").toLowerCase();
  const destinationRef = value?.destinationRef === null || value?.destinationRef === undefined ? null : String(value.destinationRef).toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(digest) || (destinationRef !== null && !/^0x[0-9a-f]{64}$/.test(destinationRef))) {
    throw new Error("invalid re-issue request");
  }
  return Object.freeze({ digest, destinationRef });
}

// Read-only view of the coordinator's RelayStore for the reconciler: no
// schema change, no write, no WAL checkpoint, never any write to the
// coordinator's directory.
// - Coordinator running (WAL with -wal and -shm present): an ordinary
//   read-only connection, which sees the committed WAL content.
// - Coordinator stopped after a clean close (no -wal left; the directory is
//   read-only to the reader, so no -shm can be created): the file is opened
//   `immutable=1`, which needs neither. A clean close checkpointed every
//   commit into the file. `consistent()` then reports false if a -wal has
//   appeared or the file changed (device, inode, size, mtime) meanwhile (the
//   coordinator started), and the reading is discarded.
// - A -wal left without a usable -shm (a crash): unavailable, never a guess.
export function openRelayStoreReadOnly(path, { busyTimeoutMs = RELAY_STORE_BUSY_TIMEOUT_MS, exists = existsSync,
  stat = (target) => statSync(target, { bigint: true }) } = {}) {
  if (typeof path !== "string" || !path.startsWith("/") || /[?#%]/.test(path)) throw new Error("relay store path must be absolute");
  if (!exists(path)) throw new Error("relay store is unavailable");
  let database;
  try {
    database = new DatabaseSync(path, { readOnly: true, timeout: busyTimeoutMs });
    database.prepare("SELECT 1 FROM transfers LIMIT 1").all();
    return Object.freeze({ database, mode: "read_only", consistent: () => true, close() { database.close(); } });
  } catch {
    try { database?.close(); } catch { /* Failed open. */ }
  }
  if (exists(`${path}-wal`)) throw new Error("relay store is unavailable");
  // Identity of the file under the immutable reading: any change of device,
  // inode, size or modification time, or a -wal appearing, before the round
  // ends discards it.
  const identity = () => { const value = stat(path); return `${value.dev}:${value.ino}:${value.size}:${value.mtimeNs}`; };
  const before = identity();
  database = new DatabaseSync(`file:${path}?immutable=1`, { readOnly: true, timeout: busyTimeoutMs });
  return Object.freeze({ database, mode: "immutable", close() { database.close(); },
    consistent: () => { try { return !exists(`${path}-wal`) && identity() === before; } catch { return false; } } });
}

function defaultWarning(entry) {
  process.stderr.write(`${JSON.stringify(entry)}\n`);
}

export class RelayStore {
  constructor(path = ":memory:", { busyTimeoutMs = RELAY_STORE_BUSY_TIMEOUT_MS, onWarning = defaultWarning } = {}) {
    if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 60_000) throw new Error("invalid RelayStore busy timeout");
    this.database = new DatabaseSync(path, { timeout: busyTimeoutMs });
    this.database.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS transfers (
        source_chain TEXT NOT NULL,
        source_ref TEXT NOT NULL,
        route_id TEXT NOT NULL,
        state TEXT NOT NULL,
        block_height INTEGER NOT NULL,
        block_hash TEXT NOT NULL,
        transaction_hash TEXT,
        event_index INTEGER,
        payload TEXT NOT NULL,
        approval_request TEXT,
        destination_ref TEXT,
        error TEXT,
        updated_at INTEGER NOT NULL,
        release_ref TEXT,
        PRIMARY KEY (source_chain, source_ref)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS checkpoints (
        source_chain TEXT PRIMARY KEY,
        block_height INTEGER NOT NULL,
        block_hash TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS approvals (
        source_chain TEXT NOT NULL,
        source_ref TEXT NOT NULL,
        signer TEXT NOT NULL,
        digest TEXT NOT NULL,
        signature TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (source_chain, source_ref, signer),
        FOREIGN KEY (source_chain, source_ref)
          REFERENCES transfers(source_chain, source_ref)
      ) STRICT;
    `);
    const columns = new Set(this.database.prepare("PRAGMA table_info(transfers)").all().map((column) => column.name));
    if (!columns.has("transaction_hash")) this.database.exec("ALTER TABLE transfers ADD COLUMN transaction_hash TEXT");
    if (!columns.has("event_index")) this.database.exec("ALTER TABLE transfers ADD COLUMN event_index INTEGER");
    if (!columns.has("approval_request")) this.database.exec("ALTER TABLE transfers ADD COLUMN approval_request TEXT");
    // The destination transaction that actually executed the transfer. It may
    // differ from destination_ref (our submitted transaction) when another
    // transaction released it first, for example after a front-run.
    if (!columns.has("release_ref")) this.database.exec("ALTER TABLE transfers ADD COLUMN release_ref TEXT");
    // Set by a destination submitter that gives up an expired approval: the
    // digest it will never send and the destination transaction it holds for
    // it (null when it never sent one). Only then may the coordinator re-issue
    // an approved or submitted transfer.
    if (!columns.has("reissue_requested")) this.database.exec("ALTER TABLE transfers ADD COLUMN reissue_requested TEXT");
    // For a re-issued approval request, the explicit declaration
    // ({ previousDigest, previousDeadlineUnix }) sent to signers with it.
    if (!columns.has("approval_reissue")) this.database.exec("ALTER TABLE transfers ADD COLUMN approval_reissue TEXT");
    // Set by the coordinator when its re-issue proof shows that the replay key
    // of a given-up approval is already used on the destination (for example
    // with leaked signatures before the deadline): never re-issued, the
    // destination submitter completes it from the release evidence instead.
    if (!columns.has("processed_elsewhere")) this.database.exec("ALTER TABLE transfers ADD COLUMN processed_elsewhere TEXT");
    // Coordinator backoff for a finalized transfer whose approval round failed
    // for a reason that may clear by itself: the number of failed rounds and
    // the earliest time of the next one. Other transfers are never held back.
    if (!columns.has("approval_attempts")) this.database.exec("ALTER TABLE transfers ADD COLUMN approval_attempts INTEGER");
    if (!columns.has("approval_retry_at")) this.database.exec("ALTER TABLE transfers ADD COLUMN approval_retry_at INTEGER");
    // The reviewed refund of a failed transfer (OPERATIONS.md): the source-chain
    // or destination transaction that returned the funds. Until it is set, the
    // reconciler counts a failed transfer as owed (refund pending).
    if (!columns.has("refund_ref")) this.database.exec("ALTER TABLE transfers ADD COLUMN refund_ref TEXT");
    // Operator review of a failed transfer that predates refusal codes: "owed"
    // (counted as refund pending). Without it, and without a refund, such a
    // row is reported as unreviewed by the reconciler.
    if (!columns.has("refund_review")) this.database.exec("ALTER TABLE transfers ADD COLUMN refund_review TEXT");
    // When the transfer was first observed, never changed by retries: the
    // reconciler alerts on the oldest unfinished transfer. Null for a row
    // from before this column (its last update is used instead).
    if (!columns.has("observed_at")) this.database.exec("ALTER TABLE transfers ADD COLUMN observed_at INTEGER");
    // One record per refunded transfer. A refund transaction may refund
    // several deposits (one vault Released log each); one log never settles
    // two transfers. `log_index` is null only for a refund recorded before
    // on-chain verification (legacy) or on Xitcoin.
    // Opening an up-to-date store reads the schema only and takes no write
    // lock (never waits for a concurrent writer); the migration runs, under
    // one write transaction, only when something is missing.
    const schema = new Set(this.database.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'index')").all().map((item) => item.name));
    const unmigrated = () => schema.has("refunds") && this.database.prepare(`SELECT EXISTS (SELECT 1 FROM transfers t WHERE t.refund_ref IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM refunds r WHERE r.source_chain = t.source_chain AND r.source_ref = t.source_ref)) AS pending`).get().pending === 1;
    if (schema.has("transfers_refund_ref") || !schema.has("refunds") || !schema.has("refunds_log") || unmigrated()) {
      this.database.exec("BEGIN IMMEDIATE");
      try {
        this.database.exec(`
          DROP INDEX IF EXISTS transfers_refund_ref;
          CREATE TABLE IF NOT EXISTS refunds (
            source_chain TEXT NOT NULL,
            source_ref TEXT NOT NULL,
            refund_ref TEXT NOT NULL,
            log_index INTEGER,
            amount TEXT NOT NULL,
            recorded_at INTEGER NOT NULL,
            PRIMARY KEY (source_chain, source_ref)
          ) STRICT;
          CREATE UNIQUE INDEX IF NOT EXISTS refunds_log ON refunds(refund_ref, log_index) WHERE log_index IS NOT NULL;
          INSERT OR IGNORE INTO refunds (source_chain, source_ref, refund_ref, log_index, amount, recorded_at)
            SELECT source_chain, source_ref, refund_ref, NULL, CAST(json_extract(payload, '$.amount') AS TEXT), updated_at
            FROM transfers WHERE refund_ref IS NOT NULL;
        `);
        this.database.exec("COMMIT");
      } catch (error) {
        this.database.exec("ROLLBACK");
        throw error;
      }
    }
    // Unverified records sharing one refund transaction are never rejected
    // (a batched refund is legitimate) but always reported for review.
    for (const duplicate of this.unverifiedSharedRefunds()) {
      try { onWarning(Object.freeze({ alert: "refund_shared_unverified", severity: "critical", refundRef: duplicate.refund_ref, transfers: duplicate.transfers })); } catch { /* Never blocks opening. */ }
    }
    // Every approval request that was replaced by a re-issue, with its
    // approvals and the destination transaction bound to it. Append-only.
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS approval_history (
        seq INTEGER PRIMARY KEY,
        source_chain TEXT NOT NULL,
        source_ref TEXT NOT NULL,
        state TEXT NOT NULL,
        approval_request TEXT NOT NULL,
        approvals TEXT NOT NULL,
        destination_ref TEXT,
        replaced_by TEXT NOT NULL,
        replaced_at INTEGER NOT NULL
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS approval_history_no_update BEFORE UPDATE ON approval_history
        BEGIN SELECT RAISE(ABORT, 'permanent'); END;
      CREATE TRIGGER IF NOT EXISTS approval_history_no_delete BEFORE DELETE ON approval_history
        BEGIN SELECT RAISE(ABORT, 'permanent'); END;
    `);
  }

  observe(record) {
    const now = Math.floor(Date.now() / 1000);
    const statement = this.database.prepare(`
      INSERT INTO transfers
        (source_chain, source_ref, route_id, state, block_height, block_hash,
         transaction_hash, event_index, payload, updated_at, observed_at)
      VALUES (?, ?, ?, 'observed', ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_chain, source_ref) DO UPDATE SET
        block_height = excluded.block_height,
        block_hash = excluded.block_hash,
        transaction_hash = excluded.transaction_hash,
        event_index = excluded.event_index,
        payload = excluded.payload,
        updated_at = excluded.updated_at
      WHERE transfers.state IN ('observed', 'reorged')
    `);
    statement.run(
      record.sourceChain,
      record.sourceRef.toLowerCase(),
      record.routeId,
      record.blockHeight,
      record.blockHash.toLowerCase(),
      record.transactionHash?.toLowerCase() ?? null,
      record.logIndex ?? record.messageIndex ?? null,
      JSON.stringify(record.payload),
      now,
      now,
    );
    return this.get(record.sourceChain, record.sourceRef);
  }

  transition(sourceChain, sourceRef, nextState, details = {}) {
    if (!progress.has(nextState)) throw new Error("unknown lifecycle state");
    const current = this.get(sourceChain, sourceRef);
    if (!current) throw new Error("transfer not found");
    if (["completed", "failed", "reorged"].includes(current.state)) throw new Error("terminal lifecycle state is immutable");
    if (details.destinationRef != null && (nextState !== "submitted"
        || (current.destination_ref !== null && current.destination_ref !== details.destinationRef))) {
      throw new Error("destination reference is immutable");
    }
    if (details.releaseRef != null && (nextState !== "completed" || !/^0x[0-9a-f]{64}$/.test(details.releaseRef)
        || (current.release_ref !== null && current.release_ref !== details.releaseRef))) {
      throw new Error("release reference is immutable and recorded only on completion");
    }
    const terminalOverride = nextState === "failed" || nextState === "reorged";
    if (!terminalOverride && progress.get(nextState) !== progress.get(current.state) + 1) {
      throw new Error(`invalid lifecycle transition ${current.state} -> ${nextState}`);
    }
    const result = this.database.prepare(`
      UPDATE transfers
      SET state = ?, destination_ref = COALESCE(?, destination_ref), release_ref = COALESCE(?, release_ref),
          error = ?, updated_at = ?
      WHERE source_chain = ? AND source_ref = ? AND state = ? AND destination_ref IS ?
    `).run(
      nextState,
      details.destinationRef ?? null,
      details.releaseRef ?? null,
      details.error ?? null,
      Math.floor(Date.now() / 1000),
      sourceChain,
      sourceRef.toLowerCase(),
      current.state,
      current.destination_ref,
    );
    if (result.changes !== 1) throw new Error("concurrent lifecycle transition");
    return this.get(sourceChain, sourceRef);
  }

  get(sourceChain, sourceRef) {
    return this.database.prepare(
      "SELECT * FROM transfers WHERE source_chain = ? AND source_ref = ?",
    ).get(sourceChain, sourceRef.toLowerCase());
  }

  pending() {
    return this.database.prepare(
      "SELECT * FROM transfers WHERE state NOT IN ('completed', 'failed', 'reorged') ORDER BY updated_at",
    ).all();
  }

  // Finalized transfers whose next approval round is due, oldest first. A
  // transfer in backoff never holds back another one.
  approvalCandidates({ nowUnix, limit = 100 }) {
    if (!Number.isSafeInteger(nowUnix) || nowUnix < 0) throw new Error("invalid current time");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) throw new Error("invalid approval candidate limit");
    return this.database.prepare(`
      SELECT * FROM transfers WHERE state = 'finalized' AND (approval_retry_at IS NULL OR approval_retry_at <= ?)
      ORDER BY COALESCE(approval_retry_at, 0), updated_at, source_chain, source_ref LIMIT ?
    `).all(nowUnix, limit);
  }

  // Finalized transfers waiting for their backoff to end.
  approvalBackoffCount({ nowUnix }) {
    if (!Number.isSafeInteger(nowUnix) || nowUnix < 0) throw new Error("invalid current time");
    return this.database.prepare(`
      SELECT COUNT(*) AS count FROM transfers WHERE state = 'finalized' AND approval_retry_at > ?
    `).get(nowUnix).count;
  }

  // Records a failed approval round that may clear by itself: the reason code,
  // one more attempt, and the earliest time of the next round. Finalized only.
  deferApproval(sourceChain, sourceRef, { code, retryAt }) {
    if (typeof code !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(code)) throw new Error("invalid deferral code");
    if (!Number.isSafeInteger(retryAt) || retryAt < 0) throw new Error("invalid retry time");
    const result = this.database.prepare(`
      UPDATE transfers SET approval_attempts = COALESCE(approval_attempts, 0) + 1, approval_retry_at = ?, error = ?, updated_at = ?
      WHERE source_chain = ? AND source_ref = ? AND state = 'finalized'
    `).run(retryAt, JSON.stringify({ deferred: code }), Math.floor(Date.now() / 1000), sourceChain, sourceRef.toLowerCase());
    if (result.changes !== 1) throw new Error("only a finalized transfer may be deferred");
    return this.get(sourceChain, sourceRef);
  }

  // A finalized transfer that can never be approved under the signers'
  // policy: terminal `failed` with the refusal code. Its refund is manual
  // (OPERATIONS.md); no approval is ever requested for it again.
  refuseTransfer(sourceChain, sourceRef, { code }) {
    if (typeof code !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(code)) throw new Error("invalid refusal code");
    const current = this.get(sourceChain, sourceRef);
    if (!current || current.state !== "finalized") throw new Error("only a finalized transfer may be refused");
    return this.transition(sourceChain, sourceRef, "failed", { error: JSON.stringify({ refused: code }) });
  }

  // Refund transactions recorded without a verified log for more than one
  // transfer.
  unverifiedSharedRefunds() {
    return this.database.prepare(`SELECT refund_ref, count(*) AS transfers FROM refunds WHERE log_index IS NULL
      GROUP BY refund_ref HAVING count(*) > 1 ORDER BY refund_ref`).all();
  }

  // Records the reviewed refund of a failed transfer: the transaction that
  // returned the funds (32-byte hash) and, for a Cronos deposit, the verified
  // vault Released log ({ logIndex, amount }) that paid exactly its amount.
  // Set once; idempotent for the same values.
  recordRefund(sourceChain, sourceRef, refundRef, evidence = null) {
    return this.#refund(sourceChain, sourceRef, refundRef, evidence, `
      UPDATE transfers SET refund_ref = ?, updated_at = ?
      WHERE source_chain = ? AND source_ref = ? AND state = 'failed' AND (refund_ref IS NULL OR refund_ref = ?)
    `, (statement, reference, now, ref) => statement.run(reference, now, sourceChain, ref, reference),
    "only a failed transfer without another refund may record a refund");
  }

  // Records the refund of an approved or submitted Cronos deposit that can
  // never mint (for example one its destination submitter rejected): the row
  // becomes `failed` with the refund in one conditional write, only if it is
  // still exactly the reviewed approval (same digest, no re-issue requested).
  // The caller must first have proved the approval dead and unused on the
  // destination, after every signer journal closed the deposit.
  refundUnmintable(sourceChain, sourceRef, { refundRef, digest, reason, evidence = null }) {
    const expected = String(digest ?? "").toLowerCase();
    if (sourceChain !== "cronos") throw new Error("only an inbound deposit can be refunded as unmintable");
    if (!/^0x[0-9a-f]{64}$/.test(expected)) throw new Error("refund reference and digest must contain 32 bytes");
    if (typeof reason !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(reason)) throw new Error("invalid refund reason");
    return this.#refund(sourceChain, sourceRef, refundRef, evidence, `
      UPDATE transfers SET state = 'failed', error = ?, refund_ref = ?, updated_at = ?
      WHERE source_chain = 'cronos' AND source_ref = ? AND state IN ('approved', 'submitted') AND refund_ref IS NULL
        AND reissue_requested IS NULL AND json_extract(approval_request, '$.digest') = ?
    `, (statement, reference, now, ref) => statement.run(JSON.stringify({ refunded: reason }), reference, now, ref, expected),
    "transfer is not an approved deposit awaiting this refund");
  }

  #refund(sourceChain, sourceRef, refundRef, evidence, sql, run, refusal) {
    const reference = String(refundRef ?? "").toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(reference)) throw new Error("refund reference must be a 32-byte transaction hash");
    const ref = String(sourceRef ?? "").toLowerCase();
    const current = this.get(sourceChain, ref);
    if (!current) throw new Error(refusal);
    const amount = String(JSON.parse(current.payload).amount);
    let logIndex = null;
    if (sourceChain === "cronos") {
      if (!evidence || !Number.isSafeInteger(evidence.logIndex) || evidence.logIndex < 0) throw new Error("a Cronos refund needs its verified Released log");
      if (String(evidence.amount) !== amount) throw new Error("the refund log does not pay the deposit amount");
      logIndex = evidence.logIndex;
    } else if (evidence !== null) throw new Error("unexpected refund evidence");
    const now = Math.floor(Date.now() / 1000);
    this.database.exec("BEGIN IMMEDIATE");
    try {
      if (run(this.database.prepare(sql), reference, now, ref).changes !== 1) throw new Error(refusal);
      const existing = this.database.prepare("SELECT refund_ref, log_index FROM refunds WHERE source_chain = ? AND source_ref = ?").get(sourceChain, ref);
      if (existing) {
        if (existing.refund_ref !== reference || (existing.log_index !== null && existing.log_index !== logIndex)) throw new Error(refusal);
        if (existing.log_index === null && logIndex !== null) {
          this.database.prepare("UPDATE refunds SET log_index = ? WHERE source_chain = ? AND source_ref = ?").run(logIndex, sourceChain, ref);
        }
      } else {
        this.database.prepare("INSERT INTO refunds (source_chain, source_ref, refund_ref, log_index, amount, recorded_at) VALUES (?, ?, ?, ?, ?, ?)")
          .run(sourceChain, ref, reference, logIndex, amount, now);
      }
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      if (/UNIQUE/.test(String(error?.message))) throw new Error("this refund log is already recorded for another transfer");
      throw error;
    }
    return this.get(sourceChain, ref);
  }

  // Operator review of a failed transfer without a refusal code: it is owed
  // (counted as refund pending until its refund is recorded).
  reviewFailedAsOwed(sourceChain, sourceRef) {
    const result = this.database.prepare(`
      UPDATE transfers SET refund_review = 'owed', updated_at = ?
      WHERE source_chain = ? AND source_ref = ? AND state = 'failed' AND refund_ref IS NULL
    `).run(Math.floor(Date.now() / 1000), sourceChain, sourceRef.toLowerCase());
    if (result.changes !== 1) throw new Error("only a failed transfer without a refund can be reviewed as owed");
    return this.get(sourceChain, sourceRef);
  }

  // Failed transfers with their refund state, for the operator's check.
  failedTransfers({ limit = 1_000 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) throw new Error("invalid limit");
    return this.database.prepare(`SELECT source_chain, source_ref, block_height, payload, error, refund_ref, refund_review, updated_at
      FROM transfers WHERE state = 'failed' ORDER BY updated_at, source_chain, source_ref LIMIT ?`).all(limit);
  }

  persistApprovalRequest(sourceChain, sourceRef, request) {
    const current = this.get(sourceChain, sourceRef);
    if (!current || current.state !== "finalized") throw new Error("approval request requires a finalized transfer");
    const encoded = JSON.stringify(request);
    if (!request || typeof request !== "object" || Array.isArray(request) || encoded.length > 65_536) {
      throw new Error("invalid approval request");
    }
    if (current.approval_request && current.approval_request !== encoded) {
      throw new Error("conflicting approval request");
    }
    if (!current.approval_request) {
      this.database.prepare(`
        UPDATE transfers SET approval_request = ?, updated_at = ?
        WHERE source_chain = ? AND source_ref = ? AND state = 'finalized' AND approval_request IS NULL
      `).run(encoded, Math.floor(Date.now() / 1000), sourceChain, sourceRef.toLowerCase());
    }
    const persisted = this.get(sourceChain, sourceRef);
    if (persisted.state !== "finalized" || persisted.approval_request !== encoded) {
      throw new Error("concurrent or conflicting approval request");
    }
    return JSON.parse(persisted.approval_request);
  }

  // Replaces a persisted approval request whose deadline has passed with a
  // re-issued one for the same source event (finalized transfers, whose
  // approvals were never complete). The caller (coordinator) must have proved
  // on the destination that the expired request can never be used
  // (approval-retirement.js). This method re-checks atomically that `next`
  // spends the same source event with the same content and a strictly later
  // deadline, the persisted bytes, the lifecycle state and expiry; it archives
  // the expired request with the approvals collected for it, which can no
  // longer be submitted, and records the explicit re-issue declaration that
  // signers receive with the new request.
  reissueApprovalRequest(sourceChain, sourceRef, previous, next, { nowUnix = Math.floor(Date.now() / 1000) } = {}) {
    const { previousEncoded, nextEncoded, declaration } = reissuePair(previous, next, nowUnix);
    const ref = sourceRef.toLowerCase();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const current = this.get(sourceChain, ref);
      if (!current || current.state !== "finalized" || current.approval_request !== previousEncoded) {
        throw new Error("concurrent or conflicting approval request");
      }
      this.#archive(current, next.digest);
      const updated = this.database.prepare(`
        UPDATE transfers SET approval_request = ?, approval_reissue = ?, updated_at = ?
        WHERE source_chain = ? AND source_ref = ? AND state = 'finalized' AND approval_request = ?
      `).run(nextEncoded, JSON.stringify(declaration), Math.floor(Date.now() / 1000), sourceChain, ref, previousEncoded);
      if (updated.changes !== 1) throw new Error("concurrent or conflicting approval request");
      this.database.prepare("DELETE FROM approvals WHERE source_chain = ? AND source_ref = ?").run(sourceChain, ref);
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
    return JSON.parse(this.get(sourceChain, sourceRef).approval_request);
  }

  #archive(current, replacedBy) {
    const approvals = this.approvals(current.source_chain, current.source_ref)
      .map(({ signer, digest, signature }) => ({ signer, digest, signature }));
    this.database.prepare(`
      INSERT INTO approval_history (source_chain, source_ref, state, approval_request, approvals, destination_ref, replaced_by, replaced_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(current.source_chain, current.source_ref, current.state, current.approval_request, JSON.stringify(approvals),
      current.destination_ref, replacedBy, Math.floor(Date.now() / 1000));
  }

  // Destination submitter side of an approved-transfer re-issue: it declares
  // that it will never send `digest` (the current approval) and that it holds
  // no transaction for it other than `destinationRef` (null when it never
  // sent one). Conditional on the RelayStore row matching exactly; idempotent.
  requestReissue(sourceChain, sourceRef, { digest, destinationRef = null }) {
    const marker = reissueMarker({ digest, destinationRef });
    const ref = sourceRef.toLowerCase();
    const result = this.database.prepare(`
      UPDATE transfers SET reissue_requested = ?
      WHERE source_chain = ? AND source_ref = ? AND reissue_requested IS NULL
        AND json_extract(approval_request, '$.digest') = ?
        AND ((state = 'approved' AND destination_ref IS NULL AND ? IS NULL) OR (state = 'submitted' AND destination_ref = ?))
    `).run(JSON.stringify(marker), sourceChain, ref, marker.digest, marker.destinationRef, marker.destinationRef);
    if (result.changes === 1) return true;
    return this.get(sourceChain, ref)?.reissue_requested === JSON.stringify(marker);
  }

  reissueRequested(sourceChain, sourceRef) {
    const encoded = this.get(sourceChain, sourceRef)?.reissue_requested;
    return encoded ? reissueMarker(JSON.parse(encoded)) : null;
  }

  // Coordinator side: the given-up approval `digest` can never be re-issued
  // because the destination shows its replay key used. Conditional on the
  // submitter's request for exactly that approval; idempotent.
  markProcessedElsewhere(sourceChain, sourceRef, { digest }) {
    const marker = reissueMarker({ digest });
    const result = this.database.prepare(`
      UPDATE transfers SET processed_elsewhere = ?
      WHERE source_chain = ? AND source_ref = ? AND processed_elsewhere IS NULL AND state IN ('approved', 'submitted')
        AND json_extract(reissue_requested, '$.digest') = ? AND json_extract(approval_request, '$.digest') = ?
    `).run(JSON.stringify({ digest: marker.digest }), sourceChain, sourceRef.toLowerCase(), marker.digest, marker.digest);
    if (result.changes === 1) return true;
    return this.processedElsewhere(sourceChain, sourceRef) === marker.digest;
  }

  processedElsewhere(sourceChain, sourceRef) {
    const encoded = this.get(sourceChain, sourceRef)?.processed_elsewhere;
    return encoded ? reissueMarker(JSON.parse(encoded)).digest : null;
  }

  // Approved or submitted transfers whose submitter requested a re-issue.
  reissueRequests({ limit = 100 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) throw new Error("invalid re-issue request limit");
    return this.database.prepare(`SELECT * FROM transfers WHERE reissue_requested IS NOT NULL AND state IN ('approved', 'submitted')
      ORDER BY updated_at, source_chain, source_ref LIMIT ?`).all(limit);
  }

  // Coordinator side of an approved-transfer re-issue. Only after the
  // submitter's request for exactly this approval and transaction, and after
  // the coordinator proved on the destination that the expired approval can
  // never be used: the transfer returns to `finalized` with a re-issued
  // request for the same source event, its old request, approvals and
  // destination transaction archived, so the coordinator collects new
  // approvals (with the explicit re-issue declaration) through the normal path.
  returnForReissue(sourceChain, sourceRef, previous, next, { nowUnix = Math.floor(Date.now() / 1000) } = {}) {
    const { previousEncoded, nextEncoded, declaration } = reissuePair(previous, next, nowUnix);
    const ref = sourceRef.toLowerCase();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const current = this.get(sourceChain, ref);
      const marker = current?.reissue_requested ? reissueMarker(JSON.parse(current.reissue_requested)) : null;
      if (!current || !marker || current.processed_elsewhere !== null || current.approval_request !== previousEncoded || marker.digest !== previous.digest
          || !((current.state === "approved" && current.destination_ref === null && marker.destinationRef === null)
            || (current.state === "submitted" && current.destination_ref === marker.destinationRef))) {
        throw new Error("transfer is not awaiting this re-issue");
      }
      this.#archive(current, next.digest);
      const updated = this.database.prepare(`
        UPDATE transfers SET state = 'finalized', approval_request = ?, approval_reissue = ?, destination_ref = NULL,
          reissue_requested = NULL, error = NULL, updated_at = ?
        WHERE source_chain = ? AND source_ref = ? AND state = ? AND approval_request = ? AND destination_ref IS ?
          AND reissue_requested = ?
      `).run(nextEncoded, JSON.stringify(declaration), Math.floor(Date.now() / 1000), sourceChain, ref, current.state,
        previousEncoded, current.destination_ref, current.reissue_requested);
      if (updated.changes !== 1) throw new Error("transfer is not awaiting this re-issue");
      this.database.prepare("DELETE FROM approvals WHERE source_chain = ? AND source_ref = ?").run(sourceChain, ref);
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
    return this.get(sourceChain, sourceRef);
  }

  approvalReissue(sourceChain, sourceRef) {
    const encoded = this.get(sourceChain, sourceRef)?.approval_reissue;
    return encoded ? reissueDeclaration(JSON.parse(encoded)) : null;
  }

  approvalHistory(sourceChain, sourceRef) {
    return this.database.prepare("SELECT * FROM approval_history WHERE source_chain = ? AND source_ref = ? ORDER BY seq")
      .all(sourceChain, sourceRef.toLowerCase());
  }

  approvalRequest(sourceChain, sourceRef) {
    const encoded = this.get(sourceChain, sourceRef)?.approval_request;
    return encoded ? JSON.parse(encoded) : undefined;
  }

  recordApproval(sourceChain, sourceRef, approval) {
    const current = this.get(sourceChain, sourceRef);
    if (!current) throw new Error("transfer not found");
    if (current.state !== "finalized" && current.state !== "approved") {
      throw new Error("approvals may only be recorded for finalized transfers");
    }
    const signer = String(approval.signer).toLowerCase();
    const digest = String(approval.digest).toLowerCase();
    const signature = String(approval.signature).toLowerCase();
    const existing = this.database.prepare(`
      SELECT * FROM approvals
      WHERE source_chain = ? AND source_ref = ? AND signer = ?
    `).get(sourceChain, sourceRef.toLowerCase(), signer);
    if (existing) {
      if (existing.digest !== digest || existing.signature !== signature) {
        throw new Error("conflicting signer approval");
      }
      return existing;
    }
    this.database.prepare(`
      INSERT INTO approvals
        (source_chain, source_ref, signer, digest, signature, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(sourceChain, sourceRef.toLowerCase(), signer, digest, signature, Math.floor(Date.now() / 1000));
    return this.database.prepare(`
      SELECT * FROM approvals
      WHERE source_chain = ? AND source_ref = ? AND signer = ?
    `).get(sourceChain, sourceRef.toLowerCase(), signer);
  }

  approvals(sourceChain, sourceRef) {
    return this.database.prepare(`
      SELECT signer, digest, signature, created_at FROM approvals
      WHERE source_chain = ? AND source_ref = ? ORDER BY signer
    `).all(sourceChain, sourceRef.toLowerCase());
  }

  // One scanned range: every verified record observed and finalized, then the
  // checkpoint advanced, all or nothing.
  commitScan(sourceChain, records, blockHeight, blockHash) {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      for (const record of records) {
        const current = this.observe(record);
        if (current.state === "observed") this.transition(sourceChain, record.sourceRef, "finalized");
      }
      const checkpoint = this.advanceCheckpoint(sourceChain, blockHeight, blockHash);
      this.database.exec("COMMIT");
      return checkpoint;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  checkpoint(sourceChain) {
    return this.database.prepare(
      "SELECT * FROM checkpoints WHERE source_chain = ?",
    ).get(sourceChain);
  }

  advanceCheckpoint(sourceChain, blockHeight, blockHash) {
    if (!Number.isSafeInteger(blockHeight) || blockHeight < 0) {
      throw new Error("checkpoint height must be a non-negative safe integer");
    }
    const normalizedHash = String(blockHash).toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(normalizedHash)) throw new Error("invalid checkpoint hash");
    const current = this.checkpoint(sourceChain);
    if (current && blockHeight < current.block_height) throw new Error("checkpoint regression");
    if (current && blockHeight === current.block_height && normalizedHash !== current.block_hash) {
      throw new Error("checkpoint finality violation");
    }
    const result = this.database.prepare(`
      INSERT INTO checkpoints (source_chain, block_height, block_hash, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(source_chain) DO UPDATE SET
        block_height = excluded.block_height,
        block_hash = excluded.block_hash,
        updated_at = excluded.updated_at
      WHERE checkpoints.block_height < excluded.block_height
         OR (checkpoints.block_height = excluded.block_height AND checkpoints.block_hash = excluded.block_hash)
    `).run(sourceChain, blockHeight, normalizedHash, Math.floor(Date.now() / 1000));
    if (result.changes !== 1) throw new Error("concurrent checkpoint regression or finality violation");
    return this.checkpoint(sourceChain);
  }

  close() {
    this.database.close();
  }
}
