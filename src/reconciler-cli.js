#!/usr/bin/env node
import { readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { Reconciler, RECONCILER_MODES } from "./reconciler.js";
import { connectReconciliationSource } from "./reconciler-sources.js";
import { CronosRpcQuorum } from "./cronos-rpc.js";
import { createVaultEventWatcher } from "./vault-events.js";
import { dirname, join } from "node:path";
import { NETWORK } from "./network-identity.js";

const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

function integer(value, label, minimum, maximum) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error(`${label} is invalid`);
  return value;
}

export function loadReconcilerConfig(path) {
  const config = JSON.parse(readFileSync(path, "utf8"));
  const allowed = ["version", "mode", "storePath", "statusPath", "intervalSeconds", "reconcilerMode", "deficitRounds", "blindRounds", "stalledAfterSeconds", "tolerance", "cronos", "xitcoin", "vaultEventsPath"];
  for (const key of Object.keys(config)) if (!allowed.includes(key)) throw new Error(`unknown reconciler config field: ${key}`);
  if (config.version !== 1 || config.mode !== NETWORK.mode) throw new Error("reconciler config version or mode is invalid");
  if (!RECONCILER_MODES.includes(config.reconcilerMode)) throw new Error("reconciler mode is invalid");
  if (config.reconcilerMode === "request_pause") throw new Error("request_pause needs a guardian hook, which this service does not provide");
  const { cronos, xitcoin } = config;
  if (!cronos || !Array.isArray(cronos.rpcUrls) || cronos.rpcUrls.length < 2) throw new Error("two Cronos origins are required");
  if (!ADDRESS.test(cronos.vault) || !HEX32.test(cronos.vaultCodeHash)) throw new Error("Cronos vault or code hash is invalid");
  if (cronos.vaultEventsStartBlock !== undefined) integer(cronos.vaultEventsStartBlock, "vault events start block", 1, Number.MAX_SAFE_INTEGER);
  if (!xitcoin || !Array.isArray(xitcoin.origins) || xitcoin.origins.length < 2) throw new Error("two Xitcoin origins are required");
  if (!HEX32.test(xitcoin.routeId)) throw new Error("Xitcoin route is invalid");
  return Object.freeze({
    storePath: String(config.storePath),
    statusPath: String(config.statusPath),
    // Scanned height and latest vault events (vault-events.js), next to the
    // status file by default.
    vaultEventsPath: String(config.vaultEventsPath ?? join(dirname(String(config.statusPath)), "vault-events.json")),
    vaultEventsStartBlock: cronos.vaultEventsStartBlock ?? null,
    intervalSeconds: integer(config.intervalSeconds, "interval", 30, 3_600),
    reconcilerMode: config.reconcilerMode,
    deficitRounds: integer(config.deficitRounds, "deficit rounds", 1, 100),
    blindRounds: integer(config.blindRounds ?? 10, "blind rounds", 1, 1_000),
    stalledAfterSeconds: integer(config.stalledAfterSeconds ?? 3_600, "stalled threshold", 60, 2_592_000),
    tolerance: BigInt(config.tolerance ?? "0"),
    source: {
      cronosRpcUrls: cronos.rpcUrls, vault: cronos.vault, vaultCodeHash: cronos.vaultCodeHash.toLowerCase(),
      confirmations: integer(cronos.confirmations, "Cronos confirmations", 2, 10_000),
      xitcoinOrigins: xitcoin.origins, routeId: xitcoin.routeId.toLowerCase(),
      allowLoopbackHttp: xitcoin.allowLoopbackHttp === true,
    },
  });
}

const json = (value) => JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));

function writeStatus(path, status) {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${json(status)}\n`, { mode: 0o640 });
  renameSync(temporary, path);
}

// One round of the vault event watcher: an alert per new event, a warning
// when it cannot read, a critical `vault_events_blind` every `blindRounds`
// unreadable rounds in a row. Never throws.
export async function watchVaultEvents({ poll, alert, previous, blindRounds, unreadable, setUnreadable, nowUnix }) {
  try {
    const result = await poll();
    setUnreadable(0);
    for (const event of result.events) {
      await alert(Object.freeze({ severity: event.severity, kind: "vault_event", ...event, checkedAt: nowUnix }));
    }
    if (result.behind > 0) await alert(Object.freeze({ severity: "warning", kind: "vault_events_catching_up", behind: result.behind, checkedAt: nowUnix }));
    return { recent: result.recent, scannedTo: result.scannedTo, behind: result.behind };
  } catch (error) {
    const code = typeof error?.code === "string" && /^[a-z_]{1,64}$/.test(error.code) ? error.code : "vault_events_unavailable";
    const rounds = unreadable() + 1;
    setUnreadable(rounds);
    await alert(Object.freeze({ severity: "warning", kind: "vault_events_unavailable", reason: code, checkedAt: nowUnix }));
    if (rounds % blindRounds === 0) await alert(Object.freeze({ severity: "critical", kind: "vault_events_blind", rounds, reason: code, checkedAt: nowUnix }));
    return previous;
  }
}

async function main() {
  const [configPath] = process.argv.slice(2);
  if (!configPath || process.argv.length !== 3) throw new Error("usage: reconciler-cli /absolute/path/to/reconciler.json");
  const config = loadReconcilerConfig(configPath);
  // The coordinator's store is opened read-only for each round: no schema
  // change, no write (store.js openRelayStoreReadOnly).
  const alerts = [];
  const reconciler = new Reconciler({
    source: connectReconciliationSource({ ...config.source, storePath: config.storePath }),
    alert: async (event) => { alerts.push(event); process.stdout.write(`${json({ alert: event })}\n`); },
    mode: config.reconcilerMode, tolerance: config.tolerance, confirmations: config.deficitRounds, blindRounds: config.blindRounds,
    stalledAfterSeconds: config.stalledAfterSeconds,
  });
  // Runbook events of the vault (BRIDGE_VAULT.md): every new one is an alert,
  // and the latest ones are kept in the status file (`vaultEvents`) for the
  // alert script. A watcher that cannot read for `blindRounds` rounds in a
  // row is itself a critical alert.
  const pollVaultEvents = createVaultEventWatcher({
    rpc: new CronosRpcQuorum({ urls: config.source.cronosRpcUrls, allowLoopbackHttp: config.source.allowLoopbackHttp }),
    vault: config.source.vault, confirmations: config.source.confirmations, statePath: config.vaultEventsPath,
    startBlock: config.vaultEventsStartBlock,
  });
  let vaultEvents = { recent: [], scannedTo: null, behind: null };
  let unreadableEventRounds = 0;
  let stopping = false;
  process.once("SIGTERM", () => { stopping = true; });
  process.once("SIGINT", () => { stopping = true; });
  process.stdout.write(`${json({ ready: true, mode: config.reconcilerMode })}\n`);
  while (!stopping) {
    alerts.length = 0;
    const report = await reconciler.runOnce();
    vaultEvents = await watchVaultEvents({ poll: pollVaultEvents, alert: async (event) => { alerts.push(event); process.stdout.write(`${json({ alert: event })}\n`); },
      previous: vaultEvents, blindRounds: config.blindRounds, unreadable: () => unreadableEventRounds, setUnreadable: (value) => { unreadableEventRounds = value; },
      nowUnix: report.checkedAt });
    const status = { checkedAt: report.checkedAt, status: report.status ?? report.kind, report, alerts: [...alerts],
      vaultEvents: vaultEvents.recent, vaultEventsScannedTo: vaultEvents.scannedTo, vaultEventsBehind: vaultEvents.behind,
      stalled: report.stalled ?? [], vaultEventsBlind: unreadableEventRounds >= config.blindRounds };
    writeStatus(config.statusPath, status);
    if (report.status) process.stdout.write(`${json({ status: report.status, vaultLocked: report.vaultLocked, chainOutstanding: report.chainOutstanding, supplyBacking: report.supplyBacking, refundPending: report.refundPending, unscannedDeposits: report.unscannedDeposits, cronosHeight: report.cronosHeight, xitcoinHeight: report.xitcoinHeight })}\n`);
    for (let waited = 0; waited < config.intervalSeconds && !stopping; waited += 1) await delay(1_000);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { process.stderr.write(`reconciler stopped: ${error?.message ?? "error"}\n`); process.exitCode = 1; });
}
