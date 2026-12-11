#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { buildApprovalOnlyCoordinator, loadCoordinatorConfig, verifyCoordinatorRelease } from "./coordinator-bootstrap.js";

const CODE = /^[a-z][a-z0-9_]{0,63}$/;
// Error classes whose name is a safe, stable stop reason.
const NAMED = Object.freeze({ FinalityViolation: "finality_violation", ApprovalQuorumError: "approval_quorum_not_reached",
  PolicyRefusal: "policy_refusal", SignerJournalConflict: "signer_journal_conflict" });

// A stable reason for an operator, never a message, URL, payload or secret:
// the error's own string code when it has one, otherwise its class.
export function stopReason(error) {
  try {
    if (!error || typeof error !== "object") return "unexpected_error";
    const descriptor = Object.getOwnPropertyDescriptor(error, "code");
    const code = descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
    if (typeof code === "string" && CODE.test(code)) return code;
    const name = Object.getPrototypeOf(error)?.constructor?.name;
    if (typeof name === "string" && Object.hasOwn(NAMED, name)) return NAMED[name];
    return "unexpected_error";
  } catch { return "unexpected_error"; }
}

const write = (stream, value) => stream.write(`${JSON.stringify(value)}\n`);

// One line per cycle, plus one critical alert per refused transfer (it is
// `failed` and needs the manual refund procedure, OPERATIONS.md). Only codes,
// public source references and counts are logged.
export function logCycleReport(report, { stdout = process.stdout, stderr = process.stderr } = {}) {
  for (const item of report.refused ?? []) {
    write(stderr, { alert: "transfer_refused", severity: "critical", sourceChain: item.sourceChain, sourceRef: item.sourceRef, code: item.code });
  }
  for (const item of report.reissueFailed ?? []) {
    write(stderr, { alert: "reissue_failed", severity: "critical", sourceChain: item.sourceChain, sourceRef: item.sourceRef, code: item.code });
  }
  const deferred = report.deferred ?? [];
  write(stdout, { mode: report.mode, approved: report.approved, refused: (report.refused ?? []).length, deferred: deferred.length,
    inBackoff: report.inBackoff ?? 0, submissions: 0,
    ...(deferred.length ? { deferrals: deferred.map((item) => ({ sourceChain: item.sourceChain, sourceRef: item.sourceRef, code: item.code,
      attempts: item.attempts, retryAt: item.retryAt, ...(item.refusals ? { refusals: item.refusals } : {}) })) } : {}) });
}

// The phase that failed, for the stop line.
let stage = "configuration";

async function main() {
  const [configPath] = process.argv.slice(2);
  if (!configPath || process.argv.length !== 3) throw new Error("usage: coordinator-cli /absolute/path/to/config.json");
  if (!process.env.CREDENTIALS_DIRECTORY) throw new Error("systemd credentials directory is required");
  const config = await loadCoordinatorConfig(configPath);
  stage = "release";
  await verifyCoordinatorRelease(config, fileURLToPath(import.meta.url));
  stage = "startup";
  const runtime = await buildApprovalOnlyCoordinator(config, { credentialsDirectory: process.env.CREDENTIALS_DIRECTORY });
  let stopping = false;
  const stop = () => { stopping = true; };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  write(process.stdout, { ready: true, mode: "approval_only", releaseCommit: config.releaseCommit });
  stage = "cycle";
  try {
    while (!stopping) {
      logCycleReport(await runtime.runOnce());
      if (!stopping) await delay(config.cycleIntervalMs);
    }
  } finally {
    runtime.close();
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    write(process.stderr, { event: "coordinator_stopped", stage, reason: stopReason(error) });
    process.exitCode = 1;
  });
}
