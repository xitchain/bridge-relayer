import { AbiCoder, Interface, getAddress, keccak256, zeroPadValue } from "ethers";

import { CronosRpcQuorum } from "./cronos-rpc.js";
import { normalizeBytes32 } from "./protocol.js";

// On-chain proof of a manual deposit refund (OPERATIONS.md): a successful,
// final Cronos transaction in which the vault emitted
// `Released(refundBurnId(depositId), depositor, amount, …)` paying exactly the
// deposit amount. Every origin must return the same receipt.

const RELEASED = new Interface([
  "event Released(bytes32 indexed sourceBurnId,address indexed recipient,uint256 amount,uint64 signerSetVersion)",
]).getEvent("Released").topicHash;

export class RefundUnproven extends Error {
  constructor(code) { super(code); this.name = "RefundUnproven"; this.code = code; }
}

// The vault's own `refundBurnId(depositId)` (contracts main):
// keccak256(abi.encode("XITCOIN_BRIDGE_REFUND_V1", depositId)).
export function refundBurnId(depositId) {
  return keccak256(AbiCoder.defaultAbiCoder().encode(["string", "bytes32"], ["XITCOIN_BRIDGE_REFUND_V1", normalizeBytes32(depositId)]));
}

export function createRefundVerifier({ cronos, cronosVault, cronosConfirmations }) {
  if (!(cronos instanceof CronosRpcQuorum)) throw new Error("a bounded Cronos quorum transport is required");
  const vault = getAddress(cronosVault).toLowerCase();
  if (!Number.isSafeInteger(cronosConfirmations) || cronosConfirmations < 1 || cronosConfirmations > 10_000) {
    throw new Error("Cronos confirmations are invalid");
  }
  // Resolves with { logIndex, amount, blockNumber } of the one log that pays
  // this deposit's refund; rejects with RefundUnproven otherwise.
  return async function verifyRefund({ refundRef, depositId, depositor, amount }) {
    const fail = (code) => { throw new RefundUnproven(code); };
    try {
      await cronos.chainId();
      const receipts = await cronos.receipts(String(refundRef).toLowerCase());
      if (receipts.some((value) => value === null || JSON.stringify(value) !== JSON.stringify(receipts[0]))) fail("refund_receipt_disagreement");
      const receipt = receipts[0];
      if (receipt.status !== "0x1") fail("refund_reverted");
      const finalHeight = (await cronos.tip()) - cronosConfirmations;
      if (receipt.blockNumber > finalHeight) fail("refund_not_final");
      if ((await cronos.block(receipt.blockNumber)).hash !== receipt.blockHash) fail("refund_not_canonical");
      const burnId = refundBurnId(depositId).toLowerCase();
      const recipient = zeroPadValue(getAddress(depositor), 32).toLowerCase();
      const matches = receipt.logs.filter((log) => !log.removed && log.address.toLowerCase() === vault && log.topics.length === 3
        && log.topics[0] === RELEASED && log.topics[1] === burnId && log.topics[2] === recipient);
      if (matches.length !== 1) fail("refund_log_missing");
      const [paid] = AbiCoder.defaultAbiCoder().decode(["uint256", "uint64"], matches[0].data);
      if (paid.toString() !== String(amount)) fail("refund_amount_mismatch");
      return Object.freeze({ logIndex: matches[0].logIndex, amount: paid.toString(), blockNumber: receipt.blockNumber });
    } catch (error) {
      if (error instanceof RefundUnproven) throw error;
      throw new RefundUnproven("refund_unavailable");
    }
  };
}
