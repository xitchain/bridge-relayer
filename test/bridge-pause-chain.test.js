// Guardian pause and signer resume accepted by a real xitcoind (XITCOIND_BIN):
// the Xitcoin half of docs/BRIDGE_PAUSE.md, with the approvals the tool makes.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { computeAddress } from "ethers";

import { signAsGuardian, signAsSigner, verifyPauseApprovals } from "../src/bridge-pause.js";
import { routeConfigOf } from "../src/control-origins.js";
import { NETWORK } from "../src/network-identity.js";
import { keys, signers } from "./fixtures/destination.js";
import { ROUTE_ID, startXitcoinNode, xitcoindAvailability } from "./xitcoin/harness.js";

const chain = xitcoindAvailability();
const options = { skip: chain.skip || (NETWORK.mode !== "testnet" && "the local chain runs the testnet identity"), timeout: 300_000 };
const GUARDIAN = computeAddress(keys[3].publicKey);
const digestSigner = (key) => ({ signerAddress: computeAddress(key.publicKey), async signDigest(digest) { return key.sign(digest).serialized; } });
const base = { version: 1, network: NETWORK.mode, xitcoinChainId: NETWORK.xitcoinChainId, cronosChainId: NETWORK.cronosChainId, routeId: ROUTE_ID,
  vault: "0x3C303F0dEe15E533B1f29CC51fc06d59Bd4EFd65", cronos: null };
const now = () => Math.floor(Date.now() / 1000);

let node;
before(async () => {
  if (options.skip) return;
  node = await startXitcoinNode({ binary: chain.binary, signers: [...signers], guardian: GUARDIAN });
});
after(async () => { await node?.stop(); });

async function applied(args) {
  let hash;
  try {
    hash = node.bridgeTx(args);
  } catch {
    return false;
  }
  return (await node.committed(hash)).tx_result.code === 0;
}

async function pauseArgs({ nonce, expiresUnix, key = keys[3] }) {
  const plan = { ...base, action: "pause", chain: { guardian: computeAddress(key.publicKey), nonce: String(nonce), expiresUnix: String(expiresUnix) } };
  const approval = await signAsGuardian(plan, digestSigner(key));
  verifyPauseApprovals(plan, [approval]);
  return ["pause-route", ROUTE_ID, plan.chain.nonce, plan.chain.expiresUnix, approval.chainSignature.slice(2)];
}

test("xitcoind applies a guardian pause, then a resume approved by two signers", options, async () => {
  const before = await node.route();
  assert.equal(before.paused, false);
  assert.equal(await applied(await pauseArgs({ nonce: now(), expiresUnix: now() + 3600, key: keys[0] })), false, "a signer is not the guardian");
  assert.equal(await applied(await pauseArgs({ nonce: now(), expiresUnix: now() + 25 * 3600 })), false, "a pause is valid for 24 hours at most");
  const pause = await pauseArgs({ nonce: now(), expiresUnix: now() + 12 * 3600 });
  assert.equal(await applied(pause), true);
  const paused = await node.route();
  assert.equal(paused.paused, true);
  assert.equal(paused.control_nonce, before.control_nonce);

  const plan = { ...base, action: "resume", chain: { routeConfig: routeConfigOf(paused), nonce: (BigInt(paused.control_nonce) + 1n).toString(),
    notBeforeUnix: String(now() - 60), expiresUnix: String(now() + 3600) } };
  const approvals = [await signAsSigner(plan, digestSigner(keys[2])), await signAsSigner(plan, digestSigner(keys[0]))];
  verifyPauseApprovals(plan, approvals);
  const resume = (list) => ["resume-route", ROUTE_ID, plan.chain.nonce, plan.chain.notBeforeUnix, plan.chain.expiresUnix, ...list];
  const signatures = approvals.map((approval) => approval.chainSignature.slice(2));
  assert.equal(await applied(resume([signatures[0], signatures[0]])), false, "one signer is not enough");
  assert.equal(await applied(resume(signatures)), true);
  const open = await node.route();
  assert.equal(open.paused, false);
  assert.equal(open.control_nonce, plan.chain.nonce);
  assert.deepEqual(routeConfigOf(open), routeConfigOf(before));

  // Neither the pause nor the resume can be replayed.
  assert.equal(await applied(pause), false);
  assert.equal(await applied(await pauseArgs({ nonce: now() + 1, expiresUnix: now() + 3600 })), true);
  assert.equal(await applied(resume(signatures)), false);
  assert.equal((await node.route()).paused, true);
});
