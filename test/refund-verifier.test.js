import assert from "node:assert/strict";
import test from "node:test";

import { AbiCoder, Interface, keccak256, zeroPadValue } from "ethers";

import { CronosRpcQuorum } from "../src/cronos-rpc.js";
import { createRefundVerifier, refundBurnId } from "../src/refund-verifier.js";

const vault = "0x00000000000000000000000000000000000000aa";
const depositor = "0x00000000000000000000000000000000000000bb";
const depositId = `0x${"01".repeat(32)}`;
const refundTx = `0x${"0c".repeat(32)}`;
const blockHash = `0x${"0d".repeat(32)}`;
const released = new Interface(["event Released(bytes32 indexed sourceBurnId,address indexed recipient,uint256 amount,uint64 signerSetVersion)"]).getEvent("Released").topicHash;

function log({ index, burnId = refundBurnId(depositId), to = depositor, amount = 7n, address = vault }) {
  return { address, topics: [released, burnId, zeroPadValue(to, 32)], data: AbiCoder.defaultAbiCoder().encode(["uint256", "uint64"], [amount, 1n]),
    removed: false, logIndex: `0x${index.toString(16)}`, transactionIndex: "0x0", transactionHash: refundTx, blockHash, blockNumber: "0x64" };
}

function verifier({ logs, status = "0x1", tip = 200, hash = blockHash, disagree = false }) {
  const fetchImpl = async (url, { body }) => {
    const call = JSON.parse(body);
    const result = {
      eth_chainId: "0x152",
      eth_blockNumber: `0x${tip.toString(16)}`,
      eth_getBlockByNumber: { number: call.params[0], hash, parentHash: `0x${"0e".repeat(32)}`, timestamp: "0x10" },
      eth_getTransactionReceipt: { transactionHash: refundTx, blockHash, blockNumber: "0x64", transactionIndex: "0x0", status,
        from: "0x00000000000000000000000000000000000000cc", to: vault, contractAddress: null, gasUsed: "0x1",
        logs: disagree && String(url.href ?? url).includes(":2/") ? logs.slice(1) : logs },
    }[call.method];
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
  };
  return createRefundVerifier({ cronos: new CronosRpcQuorum({ urls: ["http://127.0.0.1:1", "http://127.0.0.1:2"], allowLoopbackHttp: true, fetchImpl }),
    cronosVault: vault, cronosConfirmations: 10 });
}

const input = { refundRef: refundTx, depositId, depositor, amount: "7" };

test("a refund is proven by the vault's final Released log paying exactly the deposit", async () => {
  // A batched refund: the log of another deposit sits beside this one.
  const other = log({ index: 0, burnId: refundBurnId(`0x${"02".repeat(32)}`) });
  assert.deepEqual(await verifier({ logs: [other, log({ index: 1 })] })(input), { logIndex: 1, amount: "7", blockNumber: 100 });
});

test("a refund that is not exactly proven is refused with a stable code", async () => {
  const cases = [
    [{ logs: [log({ index: 0 })], status: "0x0" }, "refund_reverted"],
    [{ logs: [log({ index: 0 })], tip: 105 }, "refund_not_final"],
    [{ logs: [log({ index: 0 })], hash: `0x${"ff".repeat(32)}` }, "refund_not_canonical"],
    [{ logs: [log({ index: 0, amount: 6n })] }, "refund_amount_mismatch"],
    [{ logs: [log({ index: 0, to: "0x00000000000000000000000000000000000000dd" })] }, "refund_log_missing"],
    [{ logs: [log({ index: 0, address: "0x00000000000000000000000000000000000000ee" })] }, "refund_log_missing"],
    [{ logs: [log({ index: 0, burnId: depositId })] }, "refund_log_missing"],
    [{ logs: [log({ index: 0 }), log({ index: 1 })], disagree: true }, "refund_receipt_disagreement"],
  ];
  for (const [options, code] of cases) {
    await assert.rejects(verifier(options)(input), (error) => error.code === code, code);
  }
});

test("the refund burn id is the vault's: keccak256(abi.encode(\"XITCOIN_BRIDGE_REFUND_V1\", depositId))", () => {
  // Independent encoding: string offset, bytes32, string length, padded tag.
  const tag = Buffer.from("XITCOIN_BRIDGE_REFUND_V1").toString("hex").padEnd(64, "0");
  const encoded = `0x${"40".padStart(64, "0")}${"01".repeat(32)}${(24).toString(16).padStart(64, "0")}${tag}`;
  assert.equal(refundBurnId(depositId), keccak256(encoded));
});
