import test from "node:test";
import assert from "node:assert/strict";
import { Interface, id } from "ethers";

import {
  CronosFinalizedWatcher,
  FinalityViolation,
  RangeNotFinalized,
  XitcoinFinalizedWatcher,
} from "../src/watchers.js";
import { scanFinalizedBatch } from "../src/coordinator.js";

const blockHash = `0x${"11".repeat(32)}`;
const txHash = `0x${"22".repeat(32)}`;
const depositId = `0x${"33".repeat(32)}`;
const route = id("cronos-xitcoin-xtc-v1");
const vault = "0x1111111111111111111111111111111111111111";
const depositor = "0x2222222222222222222222222222222222222222";
const recipient = "0x3333333333333333333333333333333333333333";
const iface = new Interface([
  "event Deposited(bytes32 indexed depositId,bytes32 indexed routeId,address indexed depositor,address recipient,uint256 amount,uint256 nonce)",
]);
const encoded = iface.encodeEventLog(iface.getEvent("Deposited"), [depositId, route, depositor, recipient, 500n, 7n]);
const log = {
  address: vault,
  blockNumber: 100,
  blockHash,
  transactionHash: txHash,
  index: 2,
  topics: encoded.topics,
  data: encoded.data,
};

function cronosProvider(overrides = {}) {
  return {
    async getBlockNumber() { return 200; },
    async getBlock(height) { return { number: height, hash: blockHash }; },
    async getLogs() { return [log]; },
    ...overrides,
  };
}

test("Cronos watcher accepts only an agreed and finalized canonical deposit", async () => {
  const watcher = new CronosFinalizedWatcher({
    providers: [cronosProvider(), cronosProvider()],
    vault,
    routeId: route,
    confirmations: 64,
  });
  assert.equal(await watcher.latestFinalizedHeight(), 136);
  const [record] = await watcher.events(100, 100);
  assert.equal(record.sourceRef, depositId.slice(2));
  assert.equal(record.payload.depositId, depositId);
  assert.equal(record.payload.amount, "500");
  assert.equal(record.payload.nonce, "7");
  assert.match(record.payload.destination, /^xtc1/);
  assert.equal(await watcher.verifyCanonicalEvent(record), true);
});

test("Cronos watcher tolerates tip lag and stops on deep reorganization", async () => {
  const disagreeing = cronosProvider({ async getBlockNumber() { return 201; } });
  const watcher = new CronosFinalizedWatcher({ providers: [cronosProvider(), disagreeing], vault, routeId: route });
  assert.equal(await watcher.latestFinalizedHeight(), 136);

  const reorged = cronosProvider({ async getBlock(height) { return { number: height, hash: `0x${"44".repeat(32)}` }; } });
  const reorgWatcher = new CronosFinalizedWatcher({ providers: [reorged, reorged], vault, routeId: route });
  const record = new CronosFinalizedWatcher({ providers: [cronosProvider(), cronosProvider()], vault, routeId: route });
  const [deposit] = await record.events(100, 100);
  await assert.rejects(() => reorgWatcher.verifyCanonicalEvent(deposit), FinalityViolation);
});

test("a deposit is verified from the vault's own logs, whatever else its transaction emitted", async () => {
  const filters = [];
  const other = { ...log, index: 1, transactionHash: `0x${"55".repeat(32)}` };
  const reading = (logs) => cronosProvider({ async getLogs(filter) { filters.push(filter); return logs; } });
  const build = (first, second = first) => new CronosFinalizedWatcher({ providers: [reading(first), reading(second)], vault, routeId: route });
  const [record] = await build([other, log]).events(100, 100).then((records) => records.filter((item) => item.transactionHash === txHash));
  filters.length = 0;
  assert.equal(await build([other, log]).verifyCanonicalEvent(record), true);
  // One block, the vault's address and its deposit event only.
  for (const filter of filters) {
    assert.deepEqual([filter.address, filter.fromBlock, filter.toBlock, filter.topics], [vault, 100, 100, [encoded.topics[0]]]);
  }
  await assert.rejects(() => build([other]).verifyCanonicalEvent(record), /disappeared/);
  await assert.rejects(() => build([{ ...log, transactionHash: other.transactionHash }]).verifyCanonicalEvent(record), /disappeared/);
  await assert.rejects(() => build([{ ...log, blockHash: `0x${"44".repeat(32)}` }]).verifyCanonicalEvent(record), /another block/);
  await assert.rejects(() => build([log], [{ ...log, data: log.data.replace(/.$/, "1") }]).verifyCanonicalEvent(record), /RPC disagreement/);
  await assert.rejects(() => build([log], []).verifyCanonicalEvent(record), /RPC disagreement/);
});

const outbound = {
  routeId: "cronos-xitcoin-xtc-v1",
  blockHeight: 90,
  blockHash,
  transactionHash: txHash,
  messageIndex: 0,
  requestId: depositId,
  sender: "xtc1yg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3z97g2qj",
  destination: recipient,
  amount: "900",
  nonce: "4",
};

function xitcoinClient(overrides = {}) {
  return {
    async status() { return { chainId: "xitcoin-testnet-pq-1", height: 100 }; },
    async block(height) { return { height, hash: blockHash }; },
    async outboundTransfers() { return [outbound]; },
    async outboundTransfer() { return outbound; },
    ...overrides,
  };
}

test("Xitcoin watcher requires matching finalized messages from independent clients", async () => {
  const watcher = new XitcoinFinalizedWatcher({
    clients: [xitcoinClient(), xitcoinClient()],
    chainId: "xitcoin-testnet-pq-1",
    routeId: outbound.routeId,
    safetyLag: 2,
  });
  assert.equal(await watcher.latestFinalizedHeight(), 98);
  const [record] = await watcher.events(90, 90);
  assert.equal(record.sourceRef, depositId);
  assert.equal(record.payload.requestId, depositId);
  assert.equal(await watcher.verifyCanonicalEvent(record), true);
});

test("Xitcoin watcher stops on chain identity and event disagreement", async () => {
  const wrongChain = xitcoinClient({ async status() { return { chainId: "wrong", height: 100 }; } });
  const identityWatcher = new XitcoinFinalizedWatcher({
    clients: [wrongChain, wrongChain], chainId: "xitcoin-testnet-pq-1", routeId: outbound.routeId,
  });
  await assert.rejects(() => identityWatcher.latestFinalizedHeight(), FinalityViolation);

  const changed = xitcoinClient({ async outboundTransfers() { return [{ ...outbound, amount: "901" }]; } });
  const disagreementWatcher = new XitcoinFinalizedWatcher({
    clients: [xitcoinClient(), changed], chainId: "xitcoin-testnet-pq-1", routeId: outbound.routeId,
  });
  await assert.rejects(() => disagreementWatcher.events(90, 90), /RPC disagreement/);
});

test("a source that goes back one block is waited for, never read ahead of finality nor treated as a reorganization", async () => {
  let tip = 200, reads = 0;
  const moving = cronosProvider({ async getBlockNumber() { return tip; }, async getLogs() { reads += 1; return []; } });
  const watcher = new CronosFinalizedWatcher({ providers: [moving, moving], vault, routeId: route, confirmations: 64 });
  const commits = [];
  const store = { checkpoint: () => ({ block_height: 135 }), commitScan: (...args) => commits.push(args) };
  // The height is read at 200, then the same source answers 199.
  const lowered = Object.create(watcher, { latestFinalizedHeight: { value: async () => {
    const height = await CronosFinalizedWatcher.prototype.latestFinalizedHeight.call(watcher); tip = 199; return height;
  } } });
  assert.deepEqual(await scanFinalizedBatch({ watcher: lowered, store, sourceChain: "cronos" }), { from: 136, to: 135, observed: 0, idle: true });
  assert.deepEqual([reads, commits.length], [0, 0]);
  await assert.rejects(watcher.events(136, 136), (error) => error instanceof RangeNotFinalized && error instanceof FinalityViolation);
  // The source is back: the same range is read and the checkpoint moves.
  tip = 200;
  assert.deepEqual(await scanFinalizedBatch({ watcher, store, sourceChain: "cronos" }), { from: 136, to: 136, observed: 0, idle: false });
  assert.deepEqual([reads, commits.length], [2, 1]);
});
