// Signer rotation accepted by a real xitcoind (XITCOIND_BIN): the Xitcoin half
// of docs/SIGNER_ROTATION.md, with the approvals the rotation tool produces.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { SigningKey, computeAddress, getAddress } from "ethers";

import { NETWORK } from "../src/network-identity.js";
import { nextRouteConfig, rotationDigests, signRotation, validateRotationPlan, verifyRotationApprovals } from "../src/signer-rotation.js";
import { keys, signers } from "./fixtures/destination.js";
import { ROUTE_ID, startXitcoinNode, xitcoindAvailability } from "./xitcoin/harness.js";

const chain = xitcoindAvailability();
const options = { skip: chain.skip || (NETWORK.mode !== "testnet" && "the local chain runs the testnet identity"), timeout: 300_000 };
const GUARDIAN = computeAddress(keys[3].publicKey);
const replacement = new SigningKey(`0x${"15".padStart(64, "0")}`);
const RECOVERY_ADMIN = computeAddress(new SigningKey(`0x${"16".padStart(64, "0")}`).publicKey);
const digestSigner = (key) => ({ signerAddress: computeAddress(key.publicKey), async signDigest(digest) { return key.sign(digest).serialized; } });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let node;
before(async () => {
  if (options.skip) return;
  node = await startXitcoinNode({ binary: chain.binary, signers: [...signers], guardian: GUARDIAN });
});
after(async () => { await node?.stop(); });

function planFor(route, newSigners, { nonce = BigInt(route.control_nonce) + 1n } = {}) {
  const now = Math.floor(Date.now() / 1000);
  return validateRotationPlan({
    version: 1,
    network: NETWORK.mode,
    xitcoinChainId: NETWORK.xitcoinChainId,
    cronosChainId: NETWORK.cronosChainId,
    routeId: ROUTE_ID,
    vault: "0x3C303F0dEe15E533B1f29CC51fc06d59Bd4EFd65",
    currentSigners: route.bridge_signers,
    newSigners,
    chain: {
      routeConfig: {
        route_id: route.route_id,
        bridge_signers: route.bridge_signers,
        guardian: route.guardian,
        max_transfer_amount: route.max_transfer_amount,
        daily_limit: route.daily_limit,
        max_outstanding_amount: route.max_outstanding_amount,
        enabled: route.enabled,
        source_chain_id: route.source_chain_id,
      },
      nonce: nonce.toString(),
      notBeforeUnix: String(now - 60),
      expiresUnix: String(now + 3600),
    },
    cronos: {
      nonce: "0",
      signerSetVersion: "1",
      deadline: String(now + 3600),
      guardian: GUARDIAN,
      recoveryAdmin: RECOVERY_ADMIN,
    },
  });
}

function updateArgs(plan, approvals) {
  const config = nextRouteConfig(plan);
  return ["update-route", config.route_id, ...config.bridge_signers, config.guardian, config.max_transfer_amount, config.daily_limit,
    config.max_outstanding_amount, String(config.enabled), plan.chain.nonce, plan.chain.notBeforeUnix, plan.chain.expiresUnix,
    ...approvals.map((approval) => approval.chainSignature.slice(2))];
}

// Approvals are checked when the block executes, not at admission: the
// outcome is the committed result code.
async function applied(args) {
  let hash;
  try {
    hash = node.bridgeTx(args);
  } catch {
    return false;
  }
  const result = await node.committed(hash);
  return result.tx_result.code === 0;
}

async function waitFor(check) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await sleep(100);
  }
  throw new Error("the route did not change");
}

test("xitcoind applies a rotation approved by two current signers, once", options, async () => {
  const before = await node.route();
  assert.equal(before.signer_set_version, "1");
  const newSigners = [signers[0], signers[1], computeAddress(replacement.publicKey)];
  const plan = planFor(before, newSigners);
  const approvals = [await signRotation(plan, digestSigner(keys[1])), await signRotation(plan, digestSigner(keys[0]))];
  verifyRotationApprovals(plan, approvals);

  // An approval from the replacement key alone is not enough.
  const outsider = { ...approvals[0], chainSignature: await digestSigner(replacement).signDigest(rotationDigests(plan).chainDigest) };
  assert.equal(await applied(updateArgs(plan, [outsider, approvals[1]])), false);

  assert.equal(await applied(updateArgs(plan, approvals)), true);
  await waitFor(async () => (await node.route()).signer_set_version === "2");
  const after = await node.route();
  assert.deepEqual(after.bridge_signers.map((value) => getAddress(value)), newSigners.map((value) => getAddress(value)));
  for (const field of ["guardian", "max_transfer_amount", "daily_limit", "max_outstanding_amount", "enabled", "source_chain_id"]) {
    assert.equal(after[field], before[field]);
  }
  assert.equal(after.control_nonce, plan.chain.nonce);

  // The same approvals cannot apply again, and the removed signer no longer counts.
  assert.equal(await applied(updateArgs(plan, approvals)), false);
  // Rotating back, approved by the removed signer and one current signer.
  const back = planFor(after, [...signers]);
  const removed = { signer: signers[2], chainSignature: await digestSigner(keys[2]).signDigest(rotationDigests(back).chainDigest), vaultSignature: "0x" };
  const stale = [removed, await signRotation(back, digestSigner(keys[0]))];
  assert.equal(await applied(updateArgs(back, stale)), false);
  assert.equal((await node.route()).signer_set_version, "2");
});
