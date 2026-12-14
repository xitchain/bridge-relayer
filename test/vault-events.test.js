import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ZeroHash, id } from "ethers";

import { CronosRpcQuorum } from "../src/cronos-rpc.js";
import { watchVaultEvents } from "../src/reconciler-cli.js";
import { VAULT_EVENTS, releaseRevertOutcome, vaultErrorName, vaultEventOf } from "../src/vault-abi.js";
import { createVaultEventWatcher } from "../src/vault-events.js";

const vault = "0x00000000000000000000000000000000000000aa";
const guardian = "0x00000000000000000000000000000000000000bb";
const selector = (name) => id(`${name}()`).slice(0, 10);

function log(name, args, { block, index = 0, address = vault }) {
  const encoded = VAULT_EVENTS.encodeEventLog(VAULT_EVENTS.getEvent(name), args);
  return { address, topics: encoded.topics, data: encoded.data, removed: false, logIndex: `0x${index.toString(16)}`,
    transactionIndex: "0x0", transactionHash: `0x${block.toString(16).padStart(64, "0")}`, blockHash: `0x${"0d".repeat(32)}`,
    blockNumber: `0x${block.toString(16)}` };
}

function chain(logs, { tip = 100, fail = false } = {}) {
  const queries = [];
  const fetchImpl = async (_url, { body }) => {
    const call = JSON.parse(body);
    if (fail) return new Response(JSON.stringify({ jsonrpc: "2.0", id: call.id, error: { code: -32603, message: "down" } }));
    let result;
    if (call.method === "eth_chainId") result = "0x152";
    else if (call.method === "eth_blockNumber") result = `0x${chain.tip.toString(16)}`;
    else if (call.method === "eth_getLogs") {
      const filter = call.params[0];
      const from = Number(filter.fromBlock), to = Number(filter.toBlock);
      queries.push([from, to]);
      result = logs.filter((item) => Number(item.blockNumber) >= from && Number(item.blockNumber) <= to && filter.topics[0].includes(item.topics[0]));
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
  };
  chain.tip = tip;
  return { rpc: new CronosRpcQuorum({ urls: ["http://127.0.0.1:1", "http://127.0.0.1:2"], allowLoopbackHttp: true, fetchImpl }), queries };
}

test("every Runbook event is decoded with its severity; executions are warnings", () => {
  const paused = vaultEventOf(log("VaultPaused", [guardian], { block: 5, index: 2 }));
  assert.deepEqual({ ...paused, args: { ...paused.args } }, { id: `0x${"5".padStart(64, "0")}:2`, event: "VaultPaused", severity: "critical",
    blockNumber: 5, transactionHash: `0x${"5".padStart(64, "0")}`, logIndex: 2, args: { guardian } });
  const cancelled = vaultEventOf(log("QueuedActionCancelled", [id("RESUME"), 3n, 3, guardian], { block: 6 }));
  assert.deepEqual([cancelled.severity, cancelled.args.reason, cancelled.args.queuedId], ["critical", "RecoveryAdmin", "3"]);
  for (const name of ["LimitIncreaseQueued", "DepositLimitIncreaseQueued", "SignerRotationQueued", "ResumeQueued", "GuardianChangeQueued",
    "RecoveryRotationProposed", "RecoveryRotationVetoed", "VaultUnpaused", "VaultResumed", "SignersRotated", "GuardianChanged"]) {
    const fragment = VAULT_EVENTS.getEvent(name);
    const args = fragment.inputs.map((input) => (input.type === "address" ? guardian : input.type === "bytes32" ? ZeroHash : 1n));
    assert.equal(vaultEventOf(log(name, args, { block: 7 })).severity, "critical", name);
  }
  assert.equal(vaultEventOf(log("SignerRotationExecuted", [2n, guardian, guardian, guardian, 1n], { block: 8 })).severity, "warning");
  assert.equal(vaultEventOf({ ...log("VaultPaused", [guardian], { block: 5 }), topics: [ZeroHash] }), null);
});

test("a release revert with the same known custom error on every origin has a stable, bounded outcome", () => {
  assert.deepEqual(releaseRevertOutcome([selector("EnforcedPause"), selector("EnforcedPause")]), { kind: "wait", code: "route_paused", error: "EnforcedPause" });
  assert.equal(releaseRevertOutcome([selector("InvalidAddress"), selector("InvalidAddress")]).kind, "reject");
  assert.equal(releaseRevertOutcome([selector("InsufficientLiquidity"), selector("InsufficientLiquidity")]).code, "insufficient_vault_liquidity");
  // Governance errors cannot come from a release: halt, never retried.
  for (const name of ["UnauthorizedCanceller", "RecoveryAdminCancelLimitReached", "RecoveryProposalBlocked", "VetoDisabledWhilePaused", "RecoveryInProgress"]) {
    assert.deepEqual(releaseRevertOutcome([selector(name), selector(name)]), { kind: "halt", code: "unexpected_vault_error", error: name });
  }
  // No data, an unknown error or different errors: the caller's generic handling.
  assert.equal(releaseRevertOutcome([null, null]), null);
  assert.equal(releaseRevertOutcome(["0xdeadbeef", "0xdeadbeef"]), null);
  assert.equal(releaseRevertOutcome([selector("EnforcedPause"), selector("InvalidAddress")]), null);
  assert.equal(vaultErrorName("0x"), null);
});

test("the revert data of every origin reaches the verdict", async () => {
  const data = selector("SignatureExpired");
  const fetchImpl = async (_url, { body }) => {
    const call = JSON.parse(body);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: call.id, error: { code: 3, message: "execution reverted", data } }));
  };
  const rpc = new CronosRpcQuorum({ urls: ["http://127.0.0.1:1", "http://127.0.0.1:2"], allowLoopbackHttp: true, fetchImpl });
  const verdict = await rpc.callVerdict({ to: vault, data: "0x" }, "latest");
  assert.deepEqual(verdict, { reverted: true, values: [], errors: [data, data] });
  assert.deepEqual(releaseRevertOutcome(verdict.errors), { kind: "defer", code: "approval_expired_awaiting_reissue", error: "SignatureExpired" });
});

test("the watcher reports each finalized vault event once, persists its height and catches up in bounded steps", async () => {
  const directory = mkdtempSync(join(tmpdir(), "vault-events-unit-"));
  try {
    const statePath = join(directory, "vault-events.json");
    // 20 events in blocks 40 and 41 (more than one answer may hold), one in block 70.
    const logs = [...Array.from({ length: 20 }, (_, index) => log("ResumeQueued", [BigInt(index), 1_000n], { block: 40 + (index % 2), index })),
      log("VaultPaused", [guardian], { block: 70 })];
    const { rpc, queries } = chain(logs, { tip: 100 });
    const poll = createVaultEventWatcher({ rpc, vault, confirmations: 10, statePath, startBlock: 1, maxBlocks: 60 });
    const first = await poll();
    assert.equal(first.events.length, 20);
    assert.deepEqual([first.scannedTo, first.behind], [60, 30]);
    assert.ok(queries.some(([from, to]) => from === to && from === 40)); // halved down to one block
    assert.deepEqual(first.events.map((event) => event.blockNumber), [...Array(10).fill(40), ...Array(10).fill(41)]);
    const second = await poll();
    assert.deepEqual(second.events.map((event) => event.event), ["VaultPaused"]);
    assert.deepEqual([second.scannedTo, second.behind, second.recent.length], [90, 0, 21]);
    assert.deepEqual((await poll()).events, []);
    // A restart reads the state: nothing is reported again.
    const restarted = createVaultEventWatcher({ rpc, vault, confirmations: 10, statePath, startBlock: 1 });
    assert.deepEqual((await restarted()).events, []);
    assert.equal(JSON.parse(readFileSync(statePath, "utf8")).scannedTo, 90);
    // Without a state file and a start block, the scan starts at the current finalized height.
    const fresh = createVaultEventWatcher({ rpc, vault, confirmations: 10, statePath: join(directory, "fresh.json") });
    assert.deepEqual([(await fresh()).events.length, JSON.parse(readFileSync(join(directory, "fresh.json"), "utf8")).scannedTo], [0, 90]);
    // A state file for another vault is refused.
    writeFileSync(join(directory, "other.json"), JSON.stringify({ version: 1, vault: guardian, scannedTo: 1, recent: [] }));
    await assert.rejects(createVaultEventWatcher({ rpc, vault, confirmations: 10, statePath: join(directory, "other.json") })(),
      (error) => error.code === "vault_events_state_invalid");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("each new vault event is an alert; a watcher that cannot read warns, then raises a critical blind alert", async () => {
  const alerts = [];
  const event = vaultEventOf(log("ResumeQueued", [0n, 1_000n], { block: 40 }));
  let unreadable = 0;
  const round = (poll, previous) => watchVaultEvents({ poll, alert: async (item) => { alerts.push(item); }, previous, blindRounds: 2,
    unreadable: () => unreadable, setUnreadable: (value) => { unreadable = value; }, nowUnix: 1 });
  const seen = await round(async () => ({ events: [event], recent: [event], scannedTo: 50, behind: 0 }), null);
  assert.deepEqual(alerts.map((item) => [item.kind, item.severity, item.event]), [["vault_event", "critical", "ResumeQueued"]]);
  alerts.length = 0;
  const failing = async () => { const error = new Error("x"); error.code = "vault_events_unavailable"; throw error; };
  assert.equal(await round(failing, seen), seen);
  assert.equal(await round(failing, seen), seen);
  assert.deepEqual(alerts.map((item) => [item.kind, item.severity]), [["vault_events_unavailable", "warning"],
    ["vault_events_unavailable", "warning"], ["vault_events_blind", "critical"]]);
  await round(async () => ({ events: [], recent: [event], scannedTo: 60, behind: 0 }), seen);
  assert.equal(unreadable, 0);
});

test("the Discord alert script sends each vault event once and still reports status changes", { skip: spawnSync("jq", ["--version"]).status !== 0 }, () => {
  const directory = mkdtempSync(join(tmpdir(), "alerte-"));
  try {
    const sent = join(directory, "sent");
    writeFileSync(join(directory, "curl"), `#!/bin/sh\nwhile [ $# -gt 1 ]; do [ "$1" = "-d" ] && printf '%s\\n' "$2" >> "${sent}"; shift; done\n`);
    chmodSync(join(directory, "curl"), 0o755);
    writeFileSync(join(directory, "url"), "https://discord.invalid/webhook\n");
    const event = vaultEventOf(log("ResumeQueued", [0n, 1_000n], { block: 40 }));
    const status = (extra) => writeFileSync(join(directory, "status.json"), JSON.stringify({ checkedAt: Math.floor(Date.now() / 1000), status: "ok",
      report: {}, vaultEvents: extra }));
    const env = { ...process.env, PATH: `${directory}:${process.env.PATH}`, XITCOIN_ALERTE_STATUS: join(directory, "status.json"),
      XITCOIN_ALERTE_ETAT: join(directory, "etat"), XITCOIN_ALERTE_VUS: join(directory, "vus"), XITCOIN_ALERTE_URL_FILE: join(directory, "url"),
      XITCOIN_ALERTE_SIGNAUX: join(directory, "signaux") };
    const run = () => assert.equal(spawnSync("sh", [new URL("../ops/alerte/xitcoin-bridge-alerte", import.meta.url).pathname], { env }).status, 0);
    status([event]);
    run(); run();
    const lines = readFileSync(sent, "utf8").trim().split("\n").map((line) => JSON.parse(line).content);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^🚨 Coffre Cronos testnet : ResumeQueued au bloc 40\. governanceNonce=0 executableAt=1000 /);
    // A status change is still reported as before.
    writeFileSync(join(directory, "status.json"), JSON.stringify({ checkedAt: Math.floor(Date.now() / 1000), status: "deficit",
      report: { vaultLocked: "1", chainOutstanding: "2", difference: "-1" }, vaultEvents: [event] }));
    run();
    const all = readFileSync(sent, "utf8").trim().split("\n");
    assert.equal(all.length, 2);
    assert.match(JSON.parse(all[1]).content, /écart détecté \(deficit\)/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("the Discord alert script reports stuck transfers, unreadable events and stopped services once each, and survives a refused send", { skip: spawnSync("jq", ["--version"]).status !== 0 }, () => {
  const directory = mkdtempSync(join(tmpdir(), "alerte-"));
  try {
    const sent = join(directory, "sent"), refuse = join(directory, "refuse"), services = join(directory, "services");
    writeFileSync(sent, "");
    // Refuses the messages matching the pattern in `refuse`, as Discord may.
    writeFileSync(join(directory, "curl"), `#!/bin/sh\nwhile [ $# -gt 1 ]; do if [ "$1" = "-d" ]; then\n`
      + `[ -s "${refuse}" ] && printf '%s' "$2" | grep -q -f "${refuse}" && exit 22\nprintf '%s\\n' "$2" >> "${sent}"; fi; shift; done\n`);
    // `services` holds the state of each installed unit.
    writeFileSync(join(directory, "systemctl"), `#!/bin/sh\ncase "$1" in\nshow) grep -q "^$5 " "${services}" && echo loaded || echo not-found;;\n`
      + `is-active) etat=$(sed -n "s/^$2 //p" "${services}"); echo "$etat"; [ "$etat" = active ];;\nesac\n`);
    for (const name of ["curl", "systemctl"]) chmodSync(join(directory, name), 0o755);
    writeFileSync(join(directory, "url"), "https://discord.invalid/webhook\n");
    writeFileSync(services, "pont-a active\npont-b active\n");
    const status = (extra = {}) => writeFileSync(join(directory, "status.json"), JSON.stringify({ checkedAt: Math.floor(Date.now() / 1000),
      status: "ok", report: { status: "ok" }, vaultEvents: [], ...extra }));
    const env = { ...process.env, PATH: `${directory}:${process.env.PATH}`, XITCOIN_ALERTE_STATUS: join(directory, "status.json"),
      XITCOIN_ALERTE_ETAT: join(directory, "etat"), XITCOIN_ALERTE_VUS: join(directory, "vus"), XITCOIN_ALERTE_URL_FILE: join(directory, "url"),
      XITCOIN_ALERTE_SIGNAUX: join(directory, "signaux"), XITCOIN_ALERTE_SERVICES: "pont-a pont-b pont-absent", XITCOIN_ALERTE_ARRET_MAX: "0" };
    const run = () => {
      const before = readFileSync(sent, "utf8").length;
      const result = spawnSync("sh", [new URL("../ops/alerte/xitcoin-bridge-alerte", import.meta.url).pathname], { env, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return readFileSync(sent, "utf8").slice(before).split("\n").filter(Boolean).map((line) => JSON.parse(line).content);
    };
    status();
    run();
    assert.deepEqual(run(), []);

    status({ stalled: [{ source: "cronos", count: 2, oldestSeconds: 7_200 }], vaultEventsBlind: true });
    const started = run();
    assert.equal(started.length, 2);
    assert.match(started[0], /transfert bloqué de Cronos vers Xitchain\. 2 en attente, le plus ancien depuis 120 minutes/);
    assert.match(started[1], /ne sont plus lisibles/);
    assert.deepEqual(run(), []);
    // A round that could not read the chains is not the end of the wait.
    status({ stalled: [], report: {}, vaultEventsBlind: true });
    assert.deepEqual(run(), []);
    status();
    const ended = run();
    assert.equal(ended.length, 2);
    assert.match(ended[0], /plus aucun transfert bloqué de Cronos vers Xitchain/);
    assert.match(ended[1], /de nouveau lisibles/);

    writeFileSync(services, "pont-a active\npont-b failed\n");
    assert.match(run().join(), /^🚨 Pont testnet : le service pont-b est arrêté\.$/);
    assert.deepEqual(run(), []);
    writeFileSync(services, "pont-a active\npont-b active\n");
    assert.match(run().join(), /pont-b fonctionne de nouveau/);

    // A refused event message neither hides the status change nor is lost.
    writeFileSync(refuse, "ResumeQueued");
    const event = vaultEventOf(log("ResumeQueued", [0n, 1_000n], { block: 40 }));
    status({ status: "deficit", report: { status: "deficit", vaultLocked: "1", chainOutstanding: "2", difference: "-1" }, vaultEvents: [event] });
    const during = run();
    assert.equal(during.length, 1);
    assert.match(during[0], /écart détecté \(deficit\)/);
    writeFileSync(refuse, "");
    assert.match(run().join(), /ResumeQueued au bloc 40/);
    assert.deepEqual(run(), []);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
