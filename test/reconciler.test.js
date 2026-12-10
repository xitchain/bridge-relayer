import test from "node:test";
import assert from "node:assert/strict";

import { Reconciler, XITCOIN_OUTSTANDING_QUERY, decodeOutstandingAmount, inFlightFromStore, reconcile } from "../src/reconciler.js";
import { RelayStore } from "../src/store.js";

function source(readings) {
  let index = 0;
  return {
    async vaultLocked() { return { amount: readings[Math.min(index, readings.length - 1)].locked, height: 100 + index }; },
    async chainOutstanding() { return { amount: readings[Math.min(index, readings.length - 1)].outstanding, height: 200 + index }; },
    async inFlight() { const reading = readings[Math.min(index++, readings.length - 1)]; return { lockedNotMinted: reading.pendingIn ?? 0n, burnedNotReleased: reading.pendingOut ?? 0n }; },
  };
}

test("reconcile classifies deficit, surplus and balanced accounting", () => {
  assert.equal(reconcile({ vaultLocked: 100n, chainOutstanding: 70n, lockedNotMinted: 20n, burnedNotReleased: 10n }).status, "ok");
  assert.equal(reconcile({ vaultLocked: 99n, chainOutstanding: 70n, lockedNotMinted: 20n, burnedNotReleased: 10n }).status, "deficit");
  assert.equal(reconcile({ vaultLocked: 101n, chainOutstanding: 70n, lockedNotMinted: 20n, burnedNotReleased: 10n }).status, "surplus");
  assert.equal(reconcile({ vaultLocked: "99", chainOutstanding: "100", lockedNotMinted: "0", burnedNotReleased: "0", tolerance: 1n }).status, "ok");
  assert.throws(() => reconcile({ vaultLocked: "-1", chainOutstanding: 0n, lockedNotMinted: 0n, burnedNotReleased: 0n }), /non-negative/);
});

test("dry-run mode alerts and records a pause request without calling any pause hook", async () => {
  const alerts = [];
  const reconciler = new Reconciler({ source: source([{ locked: 90n, outstanding: 100n }]), alert: async (event) => { alerts.push(event); }, confirmations: 2 });
  assert.equal((await reconciler.runOnce({ nowUnix: 1 })).status, "deficit");
  assert.deepEqual(alerts.map((event) => event.kind), ["reconciliation_deficit"]);
  await reconciler.runOnce({ nowUnix: 2 });
  await reconciler.runOnce({ nowUnix: 3 });
  assert.deepEqual(alerts.map((event) => event.kind), ["reconciliation_deficit", "reconciliation_deficit", "pause_request_dry_run", "reconciliation_deficit"]);
});

test("request-pause mode hands one structured request to the injected hook after consecutive deficits", async () => {
  const requests = [];
  const alerts = [];
  const reconciler = new Reconciler({
    source: source([{ locked: 90n, outstanding: 100n }, { locked: 100n, outstanding: 100n }, { locked: 90n, outstanding: 100n }, { locked: 90n, outstanding: 100n }]),
    alert: async (event) => { alerts.push(event.kind); }, requestPause: async (request) => { requests.push(request); },
    mode: "request_pause", confirmations: 2,
  });
  await reconciler.runOnce();
  await reconciler.runOnce(); // balanced once: not enough to reset the count
  assert.equal(requests.length, 0);
  await reconciler.runOnce();
  assert.equal(requests.length, 1);
  await reconciler.runOnce();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].action, "guardian_pause");
  assert.equal(requests[0].report.difference, "-10");
  assert.ok(alerts.includes("pause_requested"));
  assert.throws(() => new Reconciler({ source: source([]), alert: async () => {}, mode: "request_pause" }), /hook/);
  assert.throws(() => new Reconciler({ source: source([]), alert: async () => {}, mode: "pause_now" }), /mode/);
});

test("surplus and unreadable chains alert without requesting a pause", async () => {
  const alerts = [];
  const reconciler = new Reconciler({ source: source([{ locked: 150n, outstanding: 100n }]), alert: async (event) => { alerts.push(event.kind); }, confirmations: 1 });
  assert.equal((await reconciler.runOnce()).status, "surplus");
  const broken = new Reconciler({ source: { ...source([]), async vaultLocked() { throw new Error("RPC down"); } }, alert: async (event) => { alerts.push(event.kind); }, confirmations: 1 });
  assert.equal((await broken.runOnce()).kind, "reconciliation_unavailable");
  assert.deepEqual(alerts, ["reconciliation_surplus", "reconciliation_unavailable"]);
});

test("decodes the chain outstanding store value and sums in-flight transfers from the relay store", () => {
  assert.deepEqual(XITCOIN_OUTSTANDING_QUERY, { path: "/store/bridge/key", data: "0x07" });
  assert.equal(decodeOutstandingAmount(null), 0n);
  assert.equal(decodeOutstandingAmount(Buffer.from("033b2e3c9fd0803ce8000000", "hex").toString("base64")), 10n ** 27n);
  assert.throws(() => decodeOutstandingAmount(Buffer.alloc(33)), /256 bits/);
  const store = new RelayStore();
  const blockHash = `0x${"11".repeat(32)}`;
  store.observe({ sourceChain: "cronos", sourceRef: "aa".repeat(32), routeId: "r", blockHeight: 1, blockHash, payload: { amount: "7" } });
  store.observe({ sourceChain: "cronos", sourceRef: "bb".repeat(32), routeId: "r", blockHeight: 1, blockHash, payload: { amount: "5" } });
  store.transition("cronos", "bb".repeat(32), "failed", { error: "above chain limit" });
  store.observe({ sourceChain: "xitcoin", sourceRef: `0x${"cc".repeat(32)}`, routeId: "r", blockHeight: 1, blockHash, payload: { amount: "3" } });
  store.observe({ sourceChain: "cronos", sourceRef: "dd".repeat(32), routeId: "r", blockHeight: 1, blockHash, payload: { amount: "100" } });
  store.transition("cronos", "dd".repeat(32), "reorged");
  // The failed deposit is owed until its refund is recorded.
  assert.deepEqual(inFlightFromStore(store), { lockedNotMinted: 7n, burnedNotReleased: 3n, refundPending: 5n, cronosCheckpoint: null });
  store.recordRefund("cronos", "bb".repeat(32), `0x${"ee".repeat(32)}`);
  assert.deepEqual(inFlightFromStore(store), { lockedNotMinted: 7n, burnedNotReleased: 3n, refundPending: 0n, cronosCheckpoint: null });
  // A deposit above the Cronos height read is not in that vault balance yet.
  store.observe({ sourceChain: "cronos", sourceRef: "ef".repeat(32), routeId: "r", blockHeight: 9, blockHash, payload: { amount: "40" } });
  store.advanceCheckpoint("cronos", 9, blockHash);
  assert.deepEqual(inFlightFromStore(store, { cronosHeight: 8 }), { lockedNotMinted: 7n, burnedNotReleased: 3n, refundPending: 0n, cronosCheckpoint: 9 });
  assert.equal(inFlightFromStore(store, { cronosHeight: 9 }).lockedNotMinted, 47n);
  store.close();
});

test("chain readers accept only the bounded quorum transports and the pinned vault code and route", async () => {
  const { createCronosVaultReader, createXitcoinBridgeReader, createChainReconciliationSource } = await import("../src/reconciler-sources.js");
  const { CronosRpcQuorum } = await import("../src/cronos-rpc.js");
  const { XitcoinRpcQuorum } = await import("../src/xitcoin-rpc.js");
  const rpc = new CronosRpcQuorum({ urls: ["http://127.0.0.1:1", "http://127.0.0.1:2"], allowLoopbackHttp: true });
  const vault = "0x00000000000000000000000000000000000000aa";
  const vaultCodeHash = `0x${"12".repeat(32)}`;
  assert.throws(() => createCronosVaultReader({ rpc: { call() {} }, vault, vaultCodeHash, confirmations: 2 }), /quorum/);
  for (const hash of [`0x${"0".repeat(64)}`, "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470", "0x12"]) {
    assert.throws(() => createCronosVaultReader({ rpc, vault, vaultCodeHash: hash, confirmations: 2 }), /code hash/);
  }
  for (const confirmations of [0, 10_001, 1.5]) assert.throws(() => createCronosVaultReader({ rpc, vault, vaultCodeHash, confirmations }), /confirmations/);
  const xitcoin = new XitcoinRpcQuorum({ allowLoopbackHttp: true, origins: [{ rpcUrl: "http://127.0.0.1:3", restUrl: "http://127.0.0.1:4" },
    { rpcUrl: "http://127.0.0.1:5", restUrl: "http://127.0.0.1:6" }] });
  assert.throws(() => createXitcoinBridgeReader({ rpc: { get() {} } }), /quorum/);
  assert.throws(() => createXitcoinBridgeReader({ rpc: xitcoin, routeId: "another-route" }), /route/);
  const readers = { cronos: createCronosVaultReader({ rpc, vault, vaultCodeHash, confirmations: 2 }), xitcoin: createXitcoinBridgeReader({ rpc: xitcoin }) };
  assert.throws(() => createChainReconciliationSource({ ...readers, store: {} }), /store/);
  // Closed loopback ports: every origin unavailable, never a deficit.
  const store = new RelayStore(":memory:");
  const alerts = [];
  const reconciler = new Reconciler({ source: createChainReconciliationSource({ ...readers, store }), alert: async (event) => { alerts.push(event); } });
  const event = await reconciler.runOnce({ nowUnix: 9 });
  assert.equal(event.kind, "reconciliation_unavailable");
  assert.match(event.reason, /^(cronos|xitcoin)_origin_unavailable$/);
  assert.equal(reconciler.consecutiveDeficits, 0);
  store.close();
});

test("read failures map to alert kinds and severities and never touch the deficit count", async () => {
  const { ReconciliationReadError } = await import("../src/reconciler-sources.js");
  const alerts = [];
  let failure = null;
  const readings = source([{ locked: 90n, outstanding: 100n }]);
  const reconciler = new Reconciler({ alert: async (event) => { alerts.push(event); }, confirmations: 3, source: {
    ...readings, async vaultLocked() { if (failure) throw failure; return readings.vaultLocked(); } } });
  await reconciler.runOnce({ nowUnix: 1 });
  for (const [kind, expected, severity] of [["unavailable", "reconciliation_unavailable", "warning"],
    ["disagreement", "reconciliation_disagreement", "critical"], ["identity_mismatch", "reconciliation_identity_mismatch", "critical"],
    ["invented", "reconciliation_unavailable", "warning"]]) {
    failure = new ReconciliationReadError(kind, "cronos_test_code");
    const event = await reconciler.runOnce({ nowUnix: 2 });
    assert.deepEqual([event.kind, event.severity, event.reason], [expected, severity, "cronos_test_code"]);
    assert.equal(reconciler.consecutiveDeficits, 1);
  }
  failure = new ReconciliationReadError("unavailable", "Not A Code");
  assert.equal((await reconciler.runOnce({ nowUnix: 3 })).reason, "read_failed");
  failure = null;
  await reconciler.runOnce({ nowUnix: 4 });
  assert.equal(reconciler.consecutiveDeficits, 2);
  assert.ok(!alerts.some((event) => event.kind === "pause_request_dry_run"));
});

test("a vault deficit raises a critical alert and a guardian pause request", async () => {
  const alerts = [];
  const requests = [];
  const reconciler = new Reconciler({
    source: source([{ locked: 90n, outstanding: 100n }]),
    alert: async (event) => { alerts.push(event); }, requestPause: async (request) => { requests.push(request); },
    mode: "request_pause", confirmations: 1,
  });
  const report = await reconciler.runOnce({ nowUnix: 7 });
  assert.equal(report.status, "deficit");
  assert.equal(report.difference, "-10");
  const deficit = alerts.find((event) => event.kind === "reconciliation_deficit");
  assert.ok(deficit);
  assert.equal(deficit.severity, "critical");
  assert.equal(deficit.report.vaultLocked, "90");
  assert.equal(deficit.report.chainOutstanding, "100");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].action, "guardian_pause");
  assert.equal(requests[0].reason, "reconciliation_deficit");
  const paused = alerts.find((event) => event.kind === "pause_requested");
  assert.ok(paused);
  assert.equal(paused.severity, "critical");
  assert.equal(paused.request.action, "guardian_pause");
  assert.ok(alerts.every((event) => event.severity === "critical"));
});

// Audit regression: a refund-pending deposit (or an unscanned one) in the
// vault used to net against an unbacked mint and report "ok".
test("owed amounts outside the minted supply can never hide an unbacked mint", () => {
  const hidden = { vaultLocked: 100n, chainOutstanding: 100n, lockedNotMinted: 0n, burnedNotReleased: 0n };
  assert.equal(reconcile(hidden).status, "ok");
  const withRefund = reconcile({ ...hidden, refundPending: 10n });
  assert.deepEqual([withRefund.status, withRefund.supplyBacking, withRefund.difference], ["deficit", "90", "-10"]);
  const withUnscanned = reconcile({ ...hidden, vaultLocked: 110n, chainOutstanding: 110n, unscannedDeposits: 10n });
  assert.deepEqual([withUnscanned.status, withUnscanned.supplyBacking], ["deficit", "100"]);
  assert.equal(reconcile({ ...hidden, vaultLocked: 120n, refundPending: 10n, unscannedDeposits: 10n }).status, "ok");
  assert.equal(reconcile({ ...hidden, vaultLocked: 125n, refundPending: 10n, unscannedDeposits: 10n }).status, "surplus");
});

test("a deficit that alternates with healthy rounds still reaches the pause request; enough healthy rounds reset it", async () => {
  const alerts = [];
  const short = { locked: 90n, outstanding: 100n }, fine = { locked: 100n, outstanding: 100n };
  const reconciler = new Reconciler({ source: source([short, fine, short, fine, fine, short]), alert: async (event) => { alerts.push(event.kind); }, confirmations: 2 });
  for (let round = 0; round < 3; round += 1) await reconciler.runOnce();
  assert.equal(alerts.filter((kind) => kind === "pause_request_dry_run").length, 1);
  await reconciler.runOnce();
  await reconciler.runOnce();
  assert.equal(reconciler.consecutiveDeficits, 0);
  await reconciler.runOnce();
  assert.equal(reconciler.consecutiveDeficits, 1);
  assert.equal(alerts.filter((kind) => kind === "pause_request_dry_run").length, 1);
});

test("the reconciler reads the coordinator store read-only and counts deposits above its checkpoint", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { openRelayStoreReadOnly } = await import("../src/store.js");
  const { createChainReconciliationSource } = await import("../src/reconciler-sources.js");
  const dir = await mkdtemp(join(tmpdir(), "xitcoin-reconciler-store-"));
  const path = join(dir, "relay.sqlite");
  try {
    assert.throws(() => openRelayStoreReadOnly(path));
    const store = new RelayStore(path);
    const blockHash = `0x${"11".repeat(32)}`;
    store.observe({ sourceChain: "cronos", sourceRef: "aa".repeat(32), routeId: "r", blockHeight: 5, blockHash, payload: { amount: "7" } });
    store.advanceCheckpoint("cronos", 5, blockHash);
    const view = openRelayStoreReadOnly(path);
    assert.throws(() => view.database.exec("CREATE TABLE intruder (x INTEGER)"), /readonly/);
    view.close();
    const ranges = [];
    const source = createChainReconciliationSource({
      cronos: { async vaultLocked() { return { amount: 117n, height: 9 }; }, async depositsBetween(from, to) { ranges.push([from, to]); return [{ depositId: `0x${"bc".repeat(32)}`, amount: 10n }]; } },
      xitcoin: { async chainOutstanding() { return { amount: 100n, height: 3 }; } },
      openStore: () => openRelayStoreReadOnly(path) });
    const report = await new Reconciler({ source, alert: async () => {} }).runOnce();
    assert.deepEqual([report.status, report.lockedNotMinted, report.unscannedDeposits, report.supplyBacking], ["ok", "7", "10", "100"]);
    assert.deepEqual(ranges, [[6, 9]]);
    store.close();
    const missing = createChainReconciliationSource({ cronos: { async vaultLocked() { return { amount: 1n, height: 9 }; } },
      xitcoin: { async chainOutstanding() { return { amount: 1n, height: 3 }; } }, openStore: () => openRelayStoreReadOnly(join(dir, "none.sqlite")) });
    const event = await new Reconciler({ source: missing, alert: async () => {} }).runOnce();
    assert.deepEqual([event.kind, event.reason], ["reconciliation_unavailable", "relay_store_unavailable"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("unscanned deposits are summed from agreeing vault logs in bounded ranges", async () => {
  const { AbiCoder, Interface } = await import("ethers");
  const { CronosRpcQuorum } = await import("../src/cronos-rpc.js");
  const { createCronosVaultReader, UNSCANNED_WINDOW_BLOCKS } = await import("../src/reconciler-sources.js");
  const vault = "0x00000000000000000000000000000000000000aa";
  const topic = new Interface(["event Deposited(bytes32 indexed depositId,bytes32 indexed routeId,address indexed depositor,address recipient,uint256 amount,uint256 nonce)"]).getEvent("Deposited").topicHash;
  const log = (block, amount) => ({ address: vault, topics: [topic, `0x${"01".repeat(32)}`, `0x${"02".repeat(32)}`, `0x${"00".repeat(12)}${"03".repeat(20)}`],
    data: AbiCoder.defaultAbiCoder().encode(["address", "uint256", "uint256"], [`0x${"04".repeat(20)}`, amount, 1n]), removed: false,
    logIndex: "0x0", transactionIndex: "0x0", transactionHash: `0x${"05".repeat(32)}`, blockHash: `0x${"06".repeat(32)}`, blockNumber: `0x${block.toString(16)}` });
  const filters = [];
  const fetchImpl = async (_url, { body }) => {
    const call = JSON.parse(body);
    filters.push(call.params[0]);
    const from = Number(call.params[0].fromBlock), to = Number(call.params[0].toBlock);
    const result = [log(60, 5n), log(120, 7n)].filter((item) => Number(item.blockNumber) >= from && Number(item.blockNumber) <= to);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
  };
  const rpc = new CronosRpcQuorum({ urls: ["http://127.0.0.1:1", "http://127.0.0.1:2"], allowLoopbackHttp: true, fetchImpl });
  const reader = createCronosVaultReader({ rpc, vault, vaultCodeHash: `0x${"12".repeat(32)}`, confirmations: 2 });
  assert.deepEqual((await reader.depositsBetween(10, 149)).map((item) => item.amount), [5n, 7n]);
  assert.ok(filters.every((filter) => Number(filter.toBlock) - Number(filter.fromBlock) < 50 && filter.topics[0] === topic));
  await assert.rejects(reader.depositsBetween(1, UNSCANNED_WINDOW_BLOCKS + 1), (error) => error.code === "coordinator_scan_lagging");
});

test("the operator records a reviewed refund on a failed transfer only", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { runRelayStoreCli } = await import("../src/relay-store-cli.js");
  const dir = await mkdtemp(join(tmpdir(), "xitcoin-relay-store-cli-"));
  const path = join(dir, "relay.sqlite");
  const output = [];
  const io = { stdout: { write: (text) => output.push(text) }, stderr: { write: (text) => output.push(text) } };
  try {
    const store = new RelayStore(path);
    const ref = "ab".repeat(32);
    store.observe({ sourceChain: "cronos", sourceRef: ref, routeId: "r", blockHeight: 1, blockHash: `0x${"11".repeat(32)}`, payload: { amount: "5" } });
    store.transition("cronos", ref, "finalized");
    const args = ["record-refund", "--store", path, "--source-chain", "cronos", "--source-ref", `0x${ref}`, "--refund-tx", `0x${"cd".repeat(32)}`];
    assert.equal(runRelayStoreCli(args, io), 1);
    store.refuseTransfer("cronos", ref, { code: "amount_out_of_policy" });
    assert.equal(runRelayStoreCli(args, io), 0);
    assert.deepEqual(JSON.parse(output.at(-1)), { sourceChain: "cronos", sourceRef: ref, state: "failed",
      error: JSON.stringify({ refused: "amount_out_of_policy" }), refundRef: `0x${"cd".repeat(32)}` });
    assert.equal(inFlightFromStore(store).refundPending, 0n);
    assert.equal(runRelayStoreCli(["record-refund", "--store", "relative.sqlite", ...args.slice(3)], io), 1);
    store.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// Review regression: a deposit row written before its checkpoint (a crash
// mid-batch, before rows and checkpoint were committed together) was counted
// both in flight and as unscanned: a false critical deficit.
test("a deposit the store already holds is never counted again as unscanned", async () => {
  const { createChainReconciliationSource } = await import("../src/reconciler-sources.js");
  const store = new RelayStore(":memory:");
  const hash = `0x${"11".repeat(32)}`;
  store.advanceCheckpoint("cronos", 100, hash);
  store.observe({ sourceChain: "cronos", sourceRef: "ab".repeat(32), routeId: `0x${"22".repeat(32)}`, blockHeight: 105, blockHash: hash,
    transactionHash: hash, logIndex: 0, payload: { amount: "1000", depositId: `0x${"ab".repeat(32)}` } });
  const source = createChainReconciliationSource({
    cronos: { async vaultLocked() { return { amount: 1500n, height: 110 }; },
      async depositsBetween() { return [{ depositId: `0x${"AB".repeat(32)}`, amount: 1000n }, { depositId: `0x${"cd".repeat(32)}`, amount: 500n }]; } },
    xitcoin: { async chainOutstanding() { return { amount: 0n, height: 1 }; } }, store });
  const report = await new Reconciler({ source, alert: async () => {} }).runOnce();
  assert.deepEqual([report.status, report.lockedNotMinted, report.unscannedDeposits], ["ok", "1000", "500"]);
  store.close();
});

test("rows and their checkpoint are committed together: a failed scan writes neither", async () => {
  const { scanFinalizedBatch } = await import("../src/coordinator.js");
  const store = new RelayStore(":memory:");
  const hash = `0x${"11".repeat(32)}`;
  const record = (n) => ({ sourceChain: "cronos", sourceRef: n.repeat(64), routeId: "r", blockHeight: 5, blockHash: hash, payload: { amount: "1" } });
  const watcher = { async latestFinalizedHeight() { return 5; }, async events() { return [record("a"), record("b")]; },
    async verifyCanonicalEvent() { return true; }, async canonicalBlock() { throw new Error("RPC down"); } };
  await assert.rejects(scanFinalizedBatch({ watcher, store, sourceChain: "cronos" }), /RPC down/);
  assert.deepEqual([store.pending().length, store.checkpoint("cronos")], [0, undefined]);
  watcher.canonicalBlock = async (height) => ({ number: height, hash });
  await scanFinalizedBatch({ watcher, store, sourceChain: "cronos" });
  assert.deepEqual([store.pending().length, store.checkpoint("cronos").block_height], [2, 5]);
  store.close();
});

test("a range with more deposits than one answer may hold is halved down to single blocks", async () => {
  const { AbiCoder, Interface } = await import("ethers");
  const { CronosRpcQuorum } = await import("../src/cronos-rpc.js");
  const { createCronosVaultReader } = await import("../src/reconciler-sources.js");
  const vault = "0x00000000000000000000000000000000000000aa";
  const topic = new Interface(["event Deposited(bytes32 indexed depositId,bytes32 indexed routeId,address indexed depositor,address recipient,uint256 amount,uint256 nonce)"]).getEvent("Deposited").topicHash;
  // 12 deposits in each of blocks 40 and 41, one in block 30: 25 in one 50-block range.
  const all = [...Array(12).fill(40), ...Array(12).fill(41), 30].map((block, index) => ({ address: vault,
    topics: [topic, `0x${(index + 1).toString(16).padStart(64, "0")}`, `0x${"02".repeat(32)}`, `0x${"00".repeat(12)}${"03".repeat(20)}`],
    data: AbiCoder.defaultAbiCoder().encode(["address", "uint256", "uint256"], [`0x${"04".repeat(20)}`, 1n, 1n]), removed: false,
    logIndex: "0x0", transactionIndex: "0x0", transactionHash: `0x${"05".repeat(32)}`, blockHash: `0x${"06".repeat(32)}`, blockNumber: `0x${block.toString(16)}` }));
  let queries = 0;
  const fetchImpl = async (_url, { body }) => {
    const call = JSON.parse(body);
    queries += 1;
    const from = Number(call.params[0].fromBlock), to = Number(call.params[0].toBlock);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: call.id, result: all.filter((item) => Number(item.blockNumber) >= from && Number(item.blockNumber) <= to) }));
  };
  const reader = createCronosVaultReader({ rpc: new CronosRpcQuorum({ urls: ["http://127.0.0.1:1", "http://127.0.0.1:2"], allowLoopbackHttp: true, fetchImpl }),
    vault, vaultCodeHash: `0x${"12".repeat(32)}`, confirmations: 2 });
  const deposits = await reader.depositsBetween(1, 120);
  assert.equal(deposits.length, 25);
  assert.equal(new Set(deposits.map((item) => item.depositId)).size, 25);
  assert.ok(queries > 6);
});

test("a reconciler that cannot read for many rounds in a row raises a critical blind alert", async () => {
  const alerts = [];
  let failing = true;
  const readings = source([{ locked: 100n, outstanding: 100n }]);
  const reconciler = new Reconciler({ alert: async (event) => { alerts.push(event); }, blindRounds: 3, source: { ...readings,
    async inFlight(options) { if (failing) { const { ReconciliationReadError } = await import("../src/reconciler-sources.js"); throw new ReconciliationReadError("unavailable", "coordinator_scan_lagging"); } return readings.inFlight(options); } } });
  for (let round = 0; round < 7; round += 1) await reconciler.runOnce({ nowUnix: round });
  const blind = alerts.filter((event) => event.kind === "reconciler_blind");
  assert.deepEqual(blind.map((event) => [event.severity, event.rounds, event.reason]), [["critical", 3, "coordinator_scan_lagging"], ["critical", 6, "coordinator_scan_lagging"]]);
  failing = false;
  await reconciler.runOnce({ nowUnix: 8 });
  assert.equal(reconciler.unreadableRounds, 0);
  assert.throws(() => new Reconciler({ source: readings, alert: async () => {}, blindRounds: 0 }), /blind rounds/);
});

// Review regression: with the coordinator stopped (no -wal or -shm left) and
// its directory read-only to the reconciler, the read-only open failed.
test("the coordinator store reads read-only while the coordinator runs and immutable once it stopped cleanly", async () => {
  const { mkdtemp, rm, chmod, writeFile, unlink } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { openRelayStoreReadOnly } = await import("../src/store.js");
  const { createChainReconciliationSource } = await import("../src/reconciler-sources.js");
  const dir = await mkdtemp(join(tmpdir(), "xitcoin-reconciler-ro-"));
  const path = join(dir, "relay.sqlite");
  const hash = `0x${"11".repeat(32)}`;
  const source = () => createChainReconciliationSource({ cronos: { async vaultLocked() { return { amount: 7n, height: 5 }; } },
    xitcoin: { async chainOutstanding() { return { amount: 0n, height: 1 }; } }, openStore: () => openRelayStoreReadOnly(path) });
  try {
    const store = new RelayStore(path);
    store.observe({ sourceChain: "cronos", sourceRef: "aa".repeat(32), routeId: "r", blockHeight: 5, blockHash: hash, payload: { amount: "7" } });
    store.advanceCheckpoint("cronos", 5, hash);
    // Running: the uncheckpointed WAL content is visible.
    const running = openRelayStoreReadOnly(path);
    assert.equal(running.mode, "read_only");
    assert.equal(inFlightFromStore(running).lockedNotMinted, 7n);
    running.close();
    assert.equal((await new Reconciler({ source: source(), alert: async () => {} }).runOnce()).status, "ok");
    store.close();
    // Stopped cleanly, directory and file read-only to the reader.
    await chmod(path, 0o440);
    await chmod(dir, 0o550);
    const stopped = openRelayStoreReadOnly(path);
    if (process.getuid?.() !== 0) assert.equal(stopped.mode, "immutable");
    assert.equal(inFlightFromStore(stopped).lockedNotMinted, 7n);
    stopped.close();
    assert.equal((await new Reconciler({ source: source(), alert: async () => {} }).runOnce()).status, "ok");
    // A -wal appearing (the coordinator restarted) discards an immutable reading;
    // a -wal without a usable -shm is unavailable, never guessed.
    const view = openRelayStoreReadOnly(path);
    await chmod(dir, 0o750);
    await writeFile(`${path}-wal`, "");
    if (view.mode === "immutable") assert.equal(view.consistent(), false);
    view.close();
    await chmod(dir, 0o550);
    if (process.getuid?.() !== 0) {
      assert.throws(() => openRelayStoreReadOnly(path), /unavailable/);
      const event = await new Reconciler({ source: source(), alert: async () => {} }).runOnce();
      assert.deepEqual([event.kind, event.reason], ["reconciliation_unavailable", "relay_store_unavailable"]);
    }
    await chmod(dir, 0o750);
    await unlink(`${path}-wal`);
  } finally { await chmod(dir, 0o750).catch(() => {}); await rm(dir, { recursive: true, force: true }); }
});
