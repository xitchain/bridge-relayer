import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { id } from "ethers";

import { buildApprovalRequest } from "../src/approvals.js";
import { DIRECTION_INBOUND, DIRECTION_OUTBOUND } from "../src/protocol.js";
import { CometBftHttpClient, decodeXitcoinOutboundBlock, decodeXitcoinOutboundTransaction } from "../src/network.js";
import { createCanonicalSourceVerifier, createOutboundSourceVerifier } from "../src/source-verification.js";
import { XitcoinFinalizedWatcher } from "../src/watchers.js";

const blockHash = `0x${"11".repeat(32)}`;
const transactionHash = `0x${"22".repeat(32)}`;
const sourceRef = `0x${"33".repeat(32)}`;
const routeId = "cronos-xitcoin-xtc-v1";
const expectedCronosRouteId = id(routeId);
const destination = "xtc1zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg32rdvg9";
const recipient = "0x3333333333333333333333333333333333333333";

function watcher(record) {
  return {
    verified: 0,
    async events(from, to) {
      assert.equal(from, 100);
      assert.equal(to, 100);
      return [structuredClone(record)];
    },
    async verifyCanonicalEvent(value) {
      assert.deepEqual(value, record);
      this.verified += 1;
      return true;
    },
  };
}

function sourceEvidence(overrides = {}) {
  return { blockHeight: 100, blockHash, transactionHash, eventIndex: 2, ...overrides };
}

test("independently verifies an exact finalized Cronos deposit before signing", async () => {
  const record = {
    sourceChain: "cronos", sourceRef: sourceRef.slice(2), routeId: id(routeId), blockHeight: 100,
    blockHash, transactionHash, logIndex: 2,
    payload: { depositId: sourceRef, destination, amount: "500", nonce: "7" },
  };
  const cronosWatcher = watcher(record);
  const verify = createCanonicalSourceVerifier({ cronosWatcher, xitcoinWatcher: watcher({}), cronosRouteId: expectedCronosRouteId });
  const request = buildApprovalRequest({ direction: DIRECTION_INBOUND, payload: {
    destinationChainId: "xitcoin-testnet-pq-1", routeId, sourceChainId: "338", sourceRef, nonce: "7", destination, amount: "500",
    deadlineUnix: 1_900_000_300, sourceEvidence: sourceEvidence(),
  } });
  const result = await verify(request);
  assert.deepEqual(result, { canonical: true, finalized: true, digest: request.digest });
  assert.equal(cronosWatcher.verified, 1);
});

test("rejects substituted Cronos evidence before invoking canonical verification", async () => {
  const record = {
    routeId: id(routeId), blockHeight: 100, blockHash, transactionHash, logIndex: 2,
    payload: { depositId: sourceRef, destination, amount: "500", nonce: "7" },
  };
  const cronosWatcher = watcher(record);
  const verify = createCanonicalSourceVerifier({ cronosWatcher, xitcoinWatcher: watcher({}), cronosRouteId: expectedCronosRouteId });
  const request = buildApprovalRequest({ direction: DIRECTION_INBOUND, payload: {
    destinationChainId: "xitcoin-testnet-pq-1", routeId, sourceChainId: "338", sourceRef, nonce: "7", destination, amount: "501",
    deadlineUnix: 1_900_000_300, sourceEvidence: sourceEvidence(),
  } });
  await assert.rejects(() => verify(request), /does not match/);
  assert.equal(cronosWatcher.verified, 0);
});

test("independently verifies an exact finalized Xitcoin burn before signing", async () => {
  const record = {
    sourceChain: "xitcoin", sourceRef, routeId, blockHeight: 100, blockHash,
    transactionHash, messageIndex: 2,
    payload: { requestId: sourceRef, destination: recipient, amount: "900", nonce: "4" },
  };
  const xitcoinWatcher = watcher(record);
  const verify = createCanonicalSourceVerifier({ cronosWatcher: watcher({}), xitcoinWatcher, cronosRouteId: expectedCronosRouteId });
  const request = buildApprovalRequest({ direction: DIRECTION_OUTBOUND, payload: {
    routeId, chainId: 338, vault: "0x1111111111111111111111111111111111111111",
    sourceBurnId: sourceRef, recipient, amount: "900", signerSetVersion: 1,
    deadline: 1_900_000_300, sourceEvidence: sourceEvidence(),
  } });
  const result = await verify(request);
  assert.deepEqual(result, { canonical: true, finalized: true, digest: request.digest });
  assert.equal(xitcoinWatcher.verified, 1);
});

test("rejects missing, moved and ambiguous source evidence", async () => {
  const record = {
    routeId, blockHeight: 100, blockHash, transactionHash, messageIndex: 2,
    payload: { requestId: sourceRef, destination: recipient, amount: "900" },
  };
  const verify = createCanonicalSourceVerifier({ cronosWatcher: watcher({}), xitcoinWatcher: watcher(record), cronosRouteId: expectedCronosRouteId });
  const payload = {
    routeId, chainId: 338, vault: "0x1111111111111111111111111111111111111111",
    sourceBurnId: sourceRef, recipient, amount: "900", signerSetVersion: 1, deadline: 1_900_000_300,
  };
  await assert.rejects(() => verify(buildApprovalRequest({ direction: DIRECTION_OUTBOUND, payload })), /evidence is required/);
  await assert.rejects(() => verify(buildApprovalRequest({ direction: DIRECTION_OUTBOUND, payload: {
    ...payload, sourceEvidence: sourceEvidence({ transactionHash: `0x${"44".repeat(32)}` }),
  } })), /does not match/);
});

test("a plain XTC bank send to the dead or zero address is never accepted as burn evidence", async () => {
  // A MsgSend to an unspendable address: the coins leave the sender but no
  // bridge_outbound_burned event is emitted, so it is not a bridge burn.
  const sender = "xtc1yg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3z97g2qj";
  const deadAddresses = ["xtc1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqnrql8a", "0x000000000000000000000000000000000000dEaD",
    "0x0000000000000000000000000000000000000000"];
  const chainId = "xitcoin-testnet-pq-1";
  const encoded = Buffer.from("bank send to dead address").toString("base64");
  const bankTxHash = `0x${createHash("sha256").update(Buffer.from(encoded, "base64")).digest("hex")}`;
  const attrs = (entries) => Object.entries(entries).map(([key, value]) => ({ key, value }));

  for (const deadAddress of deadAddresses) {
    const events = [
      { type: "message", attributes: attrs({ action: "/cosmos.bank.v1beta1.MsgSend", sender, module: "bank", msg_index: "0" }) },
      { type: "coin_spent", attributes: attrs({ spender: sender, amount: "900axtc", msg_index: "0" }) },
      { type: "coin_received", attributes: attrs({ receiver: deadAddress, amount: "900axtc", msg_index: "0" }) },
      { type: "transfer", attributes: attrs({ recipient: deadAddress, sender, amount: "900axtc", msg_index: "0" }) },
      { type: "burn", attributes: attrs({ burner: deadAddress, amount: "900axtc", msg_index: "0" }) },
    ];
    // The canonical decoders read nothing out of it.
    assert.deepEqual(decodeXitcoinOutboundBlock({ transactionHashes: [bankTxHash], results: { txs_results: [{ code: 0, events }] } }), []);
    assert.deepEqual(decodeXitcoinOutboundTransaction({ transactionHash: bankTxHash, result: { tx_result: { code: 0, events } } }), []);

    const fetchImpl = async (target) => {
      const url = new URL(target);
      const result = {
        "/status": { node_info: { network: chainId }, sync_info: { latest_block_height: "102", catching_up: false } },
        "/block": { block_id: { hash: blockHash.slice(2) }, block: { header: { height: url.searchParams.get("height") }, data: { txs: [encoded] } } },
        "/block_results": { height: url.searchParams.get("height"), txs_results: [{ code: 0, events }] },
        "/tx": { height: "100", tx_result: { code: 0, events } },
      }[url.pathname];
      if (!result) throw new Error(`unexpected path ${url.pathname}`);
      return new Response(JSON.stringify({ result }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const clients = ["https://rpc-a.example.test", "https://rpc-b.example.test"].map((url) => new CometBftHttpClient({
      url, chainId, fetchImpl, onSkip: () => {},
      decodeBlock: decodeXitcoinOutboundBlock, decodeTransaction: decodeXitcoinOutboundTransaction,
    }));
    const xitcoinWatcher = new XitcoinFinalizedWatcher({ clients, chainId, routeId });
    assert.deepEqual(await xitcoinWatcher.events(100, 100), []);
    assert.equal(await clients[0].outboundTransfer(bankTxHash, 0, sourceRef), null);

    const request = buildApprovalRequest({ direction: DIRECTION_OUTBOUND, payload: {
      routeId, chainId: 338, vault: "0x1111111111111111111111111111111111111111",
      sourceBurnId: sourceRef, recipient, amount: "900", signerSetVersion: 1, deadline: 1_900_000_300,
      sourceEvidence: sourceEvidence({ transactionHash: bankTxHash, eventIndex: 0 }),
    } });
    const canonicalVerifier = createCanonicalSourceVerifier({ cronosWatcher: watcher({}), xitcoinWatcher, cronosRouteId: expectedCronosRouteId });
    await assert.rejects(() => canonicalVerifier(request), /does not match/);
    await assert.rejects(() => createOutboundSourceVerifier({ xitcoinWatcher })(request), /does not match/);
  }
});
