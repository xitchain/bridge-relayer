import { createHash } from "node:crypto";

import { Transaction, ZeroHash, concat, getAddress, id, keccak256, toUtf8Bytes } from "ethers";

import { planChecks, recovered } from "./control-plan.js";
import { NETWORKS } from "./network-identity.js";
import { chainControlDigest, vaultControlDigest } from "./signer-rotation.js";

// Pausing and reopening the bridge touches two independent rule sets:
// - Xitcoin: the guardian signs a pause valid for at most 24 hours
//   (pos-chain x/bridge/types/pause.go); two current signers approve the
//   resume (`resume_route`, x/bridge/types/control.go). The guardian cannot
//   resume the chain route.
// - Cronos vault: the guardian sends `pause` and `unpause` itself, applied at
//   once; two current signers can also queue `resume`, executed by anyone
//   after `limitIncreaseDelay`.
// A plan carries every value that is signed, never a digest: whoever signs or
// checks recomputes the digests from its fields. `chain` or `cronos` is null
// when that side is already in the wanted state or was left out.

export const PAUSE_PLAN_VERSION = 1;
export const CHAIN_ACTION_RESUME_ROUTE = "resume_route";
export const VAULT_ACTION_RESUME = id("RESUME");
export const MAX_PAUSE_WINDOW_SECONDS = 24 * 3600;
// About 73,000 are used.
export const GUARDIAN_GAS_LIMIT = 120_000n;
const GUARDIAN_PAUSE_DOMAIN_PREFIX = "xitcoin-bridge-guardian-pause-v2";
// 25,000 gwei: 3 CRO at most for one guardian transaction.
const MAX_GAS_PRICE = 25_000_000_000_000n;
const CALLS = Object.freeze({ pause: id("pause()").slice(0, 10), unpause: id("unpause()").slice(0, 10) });

const { fail, exactKeys, decimal, unix, exactAddress, signerSet } = planChecks("pause plan");

function guardianTransactionFields(cronos, call) {
  if (cronos.call !== call) fail(`the guardian call must be ${call}`);
  exactAddress(cronos.guardian, "vault guardian");
  const nonce = decimal(cronos.accountNonce, "guardian account nonce", { positive: false });
  if (nonce > BigInt(Number.MAX_SAFE_INTEGER)) fail("guardian account nonce is too large");
  if (decimal(cronos.gasPrice, "gas price") > MAX_GAS_PRICE) fail("gas price is above the limit of the tool");
}

function validateRouteConfig(config, plan, network) {
  exactKeys(config, ["route_id", "bridge_signers", "guardian", "max_transfer_amount", "daily_limit", "max_outstanding_amount", "enabled", "source_chain_id"], "chain route config");
  if (config.route_id !== plan.routeId) fail("chain route config is not for this route");
  signerSet(config.bridge_signers, "chain route config signers");
  exactAddress(config.guardian, "chain guardian");
  decimal(config.max_transfer_amount, "max transfer amount");
  decimal(config.daily_limit, "daily limit");
  decimal(config.max_outstanding_amount, "max outstanding amount");
  if (typeof config.enabled !== "boolean") fail("chain route enabled must be a boolean");
  if (config.source_chain_id !== network.cronosChainIdText) fail("chain route source chain is not Cronos of this network");
}

export function validatePausePlan(input) {
  const plan = exactKeys(input, ["version", "action", "network", "xitcoinChainId", "cronosChainId", "routeId", "vault", "chain", "cronos"], "plan");
  if (plan.version !== PAUSE_PLAN_VERSION) fail("version is unsupported");
  if (plan.action !== "pause" && plan.action !== "resume") fail("action must be pause or resume");
  if (typeof plan.network !== "string" || !Object.hasOwn(NETWORKS, plan.network)) fail("network must be testnet or mainnet");
  const network = NETWORKS[plan.network];
  if (plan.xitcoinChainId !== network.xitcoinChainId) fail("Xitcoin chain ID is not the one of this network");
  if (plan.cronosChainId !== network.cronosChainId) fail("Cronos chain ID is not the one of this network");
  if (plan.routeId !== network.routeId) fail("route ID is not the route of this network");
  exactAddress(plan.vault, "vault");
  if (plan.chain === null && plan.cronos === null) fail("nothing to do on either side");

  if (plan.chain !== null && plan.action === "pause") {
    const chain = exactKeys(plan.chain, ["guardian", "nonce", "expiresUnix"], "chain");
    exactAddress(chain.guardian, "chain guardian");
    decimal(chain.nonce, "chain pause nonce");
    unix(chain.expiresUnix, "chain expiry");
  } else if (plan.chain !== null) {
    const chain = exactKeys(plan.chain, ["routeConfig", "nonce", "notBeforeUnix", "expiresUnix"], "chain");
    validateRouteConfig(chain.routeConfig, plan, network);
    decimal(chain.nonce, "chain control nonce");
    const notBefore = unix(chain.notBeforeUnix, "chain not-before");
    if (unix(chain.expiresUnix, "chain expiry") <= notBefore) fail("chain expiry must follow its not-before time");
  }

  if (plan.cronos !== null) {
    if (plan.action === "pause" || plan.cronos.by === "guardian") {
      const cronos = exactKeys(plan.cronos, ["by", "call", "guardian", "accountNonce", "gasPrice"], "Cronos");
      if (cronos.by !== "guardian") fail("only the guardian pauses the vault");
      guardianTransactionFields(cronos, plan.action === "pause" ? "pause" : "unpause");
    } else {
      const cronos = exactKeys(plan.cronos, ["by", "signers", "nonce", "signerSetVersion", "deadline"], "Cronos");
      if (cronos.by !== "signers") fail("the vault is reopened by the guardian or by the signers");
      signerSet(cronos.signers, "vault signers");
      decimal(cronos.nonce, "vault governance nonce", { positive: false });
      decimal(cronos.signerSetVersion, "vault signer set version");
      unix(cronos.deadline, "vault approval deadline");
    }
  }
  return Object.freeze({ ...plan });
}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest();
}

// keccak256(domain || sha256(domain \0 route \0 nonce \0 expires)).
export function guardianPauseDigest({ xitcoinChainId, routeId, nonce, expiresUnix }) {
  const domain = `${GUARDIAN_PAUSE_DOMAIN_PREFIX}/${xitcoinChainId}`;
  const pauseId = sha256([domain, routeId, String(nonce), String(expiresUnix)].join("\x00"));
  return keccak256(concat([toUtf8Bytes(domain), pauseId]));
}

// The chain recomputes this hash from its stored configuration: a resume
// approved for another configuration is refused.
export function resumePayloadHash(routeConfig) {
  const config = {
    route_id: routeConfig.route_id,
    bridge_signers: [...routeConfig.bridge_signers],
    guardian: routeConfig.guardian,
    max_transfer_amount: routeConfig.max_transfer_amount,
    daily_limit: routeConfig.daily_limit,
    max_outstanding_amount: routeConfig.max_outstanding_amount,
    enabled: routeConfig.enabled,
    source_chain_id: routeConfig.source_chain_id,
  };
  return `0x${sha256(JSON.stringify({ config, state: { paused: false } })).toString("hex")}`;
}

function guardianTransaction(plan) {
  return Transaction.from({
    type: 0,
    chainId: plan.cronosChainId,
    to: getAddress(plan.vault),
    data: CALLS[plan.cronos.call],
    value: 0n,
    nonce: Number(plan.cronos.accountNonce),
    gasLimit: GUARDIAN_GAS_LIMIT,
    gasPrice: BigInt(plan.cronos.gasPrice),
  });
}

// Who signs what, recomputed from the plan's fields. `guardian` and `signers`
// list the digests each role approves; a null digest is not part of the plan.
export function pauseDigests(input) {
  const plan = validatePausePlan(input);
  const guardian = { chain: null, vault: null };
  const signers = { chain: null, vault: null };
  if (plan.chain !== null && plan.action === "pause") {
    guardian.chain = guardianPauseDigest({ xitcoinChainId: plan.xitcoinChainId, routeId: plan.routeId, nonce: plan.chain.nonce, expiresUnix: plan.chain.expiresUnix });
  } else if (plan.chain !== null) {
    signers.chain = chainControlDigest({
      xitcoinChainId: plan.xitcoinChainId,
      routeId: plan.routeId,
      action: CHAIN_ACTION_RESUME_ROUTE,
      payloadHash: resumePayloadHash(plan.chain.routeConfig),
      nonce: plan.chain.nonce,
      notBeforeUnix: plan.chain.notBeforeUnix,
      expiresUnix: plan.chain.expiresUnix,
    });
  }
  if (plan.cronos?.by === "guardian") guardian.vault = guardianTransaction(plan).unsignedHash;
  else if (plan.cronos?.by === "signers") {
    signers.vault = vaultControlDigest({
      cronosChainId: plan.cronosChainId,
      vault: plan.vault,
      action: VAULT_ACTION_RESUME,
      payloadHash: ZeroHash,
      nonce: plan.cronos.nonce,
      signerSetVersion: plan.cronos.signerSetVersion,
      deadline: plan.cronos.deadline,
    });
  }
  return Object.freeze({ plan, guardian, signers });
}

const time = (value) => new Date(Number(value) * 1000).toISOString();

// A human summary read before signing. No secret is involved.
export function describePause(input) {
  const plan = validatePausePlan(input);
  let xitcoin = "unchanged";
  if (plan.chain !== null && plan.action === "pause") {
    xitcoin = { pauseBy: getAddress(plan.chain.guardian), nonce: plan.chain.nonce, validUntil: time(plan.chain.expiresUnix) };
  } else if (plan.chain !== null) {
    xitcoin = { resumeBy: "two current signers", nonce: plan.chain.nonce, validFrom: time(plan.chain.notBeforeUnix), validUntil: time(plan.chain.expiresUnix),
      routeEnabled: plan.chain.routeConfig.enabled };
  }
  let cronos = "unchanged";
  if (plan.cronos?.by === "guardian") {
    cronos = { [plan.cronos.call]: getAddress(plan.cronos.guardian), accountNonce: plan.cronos.accountNonce, gasPrice: plan.cronos.gasPrice,
      maximumFee: (GUARDIAN_GAS_LIMIT * BigInt(plan.cronos.gasPrice)).toString() };
  } else if (plan.cronos?.by === "signers") {
    cronos = { resumeBy: "two current signers, then the vault delay", nonce: plan.cronos.nonce, signerSetVersion: plan.cronos.signerSetVersion, approvalDeadline: time(plan.cronos.deadline) };
  }
  return { action: plan.action, network: plan.network, xitcoinChainId: plan.xitcoinChainId, cronosChainId: plan.cronosChainId, vault: getAddress(plan.vault), xitcoin, cronos };
}

async function checkedSignature(digest, digestSigner, signer) {
  const signature = await digestSigner.signDigest(digest);
  if (recovered(digest, signature) !== signer) fail("signature check failed");
  return signature;
}

// Signs the guardian's part: the chain pause approval and the vault
// transaction, ready to submit from any machine.
export async function signAsGuardian(input, digestSigner) {
  const { plan, guardian } = pauseDigests(input);
  if (guardian.chain === null && guardian.vault === null) fail("this plan has nothing for the guardian to sign");
  const signer = getAddress(digestSigner.signerAddress);
  if (guardian.chain !== null && getAddress(plan.chain.guardian) !== signer) fail("this key is not the chain guardian");
  if (guardian.vault !== null && getAddress(plan.cronos.guardian) !== signer) fail("this key is not the vault guardian");
  const chainSignature = guardian.chain === null ? null : await checkedSignature(guardian.chain, digestSigner, signer);
  let vaultTransaction = null;
  if (guardian.vault !== null) {
    const transaction = guardianTransaction(plan);
    transaction.signature = await checkedSignature(guardian.vault, digestSigner, signer);
    vaultTransaction = transaction.serialized;
  }
  return { guardian: signer, chainSignature, vaultTransaction };
}

function requireCurrentSigner(plan, signer) {
  if (plan.chain !== null && !plan.chain.routeConfig.bridge_signers.some((value) => getAddress(value) === signer)) fail(`${signer} is not a current chain signer`);
  if (plan.cronos?.by === "signers" && !plan.cronos.signers.some((value) => getAddress(value) === signer)) fail(`${signer} is not a current vault signer`);
}

export async function signAsSigner(input, digestSigner) {
  const { plan, signers } = pauseDigests(input);
  if (signers.chain === null && signers.vault === null) fail("this plan has nothing for the signers to sign");
  const signer = getAddress(digestSigner.signerAddress);
  requireCurrentSigner(plan, signer);
  return {
    signer,
    chainSignature: signers.chain === null ? null : await checkedSignature(signers.chain, digestSigner, signer),
    vaultSignature: signers.vault === null ? null : await checkedSignature(signers.vault, digestSigner, signer),
  };
}

function verifyGuardian(digests, approval) {
  const { plan, guardian } = digests;
  exactKeys(approval, ["guardian", "chainSignature", "vaultTransaction"], "guardian approval");
  if (guardian.chain === null ? approval.chainSignature !== null : recovered(guardian.chain, approval.chainSignature) !== getAddress(plan.chain.guardian)) {
    fail("the guardian's chain approval does not match the plan");
  }
  if (guardian.vault === null) {
    if (approval.vaultTransaction !== null) fail("the guardian's vault transaction does not match the plan");
  } else {
    let transaction = null;
    try { transaction = Transaction.from(approval.vaultTransaction); } catch { /* refused below */ }
    if (!transaction?.signature || transaction.unsignedHash !== guardian.vault || transaction.from !== getAddress(plan.cronos.guardian)) {
      fail("the guardian's vault transaction does not match the plan");
    }
  }
  return approval;
}

function verifySigners(digests, approvals) {
  const { plan, signers } = digests;
  if (approvals.length < 2 || approvals.length > 3) fail("two or three signer approvals are required");
  const seen = new Set();
  return approvals.map((approval) => {
    exactKeys(approval, ["signer", "chainSignature", "vaultSignature"], "signer approval");
    const signer = getAddress(exactAddress(approval.signer, "approval signer"));
    requireCurrentSigner(plan, signer);
    if (seen.has(signer)) fail(`duplicate approval from ${signer}`);
    seen.add(signer);
    for (const [side, digest, signature] of [["chain", signers.chain, approval.chainSignature], ["vault", signers.vault, approval.vaultSignature]]) {
      if (digest === null ? signature !== null : recovered(digest, signature) !== signer) fail(`${side} approval of ${signer} does not match the plan`);
    }
    return { ...approval, signer };
  });
}

// Checks that the approvals are exactly the ones the plan needs.
export function verifyPauseApprovals(input, approvals) {
  const digests = pauseDigests(input);
  if (!Array.isArray(approvals)) fail("approvals must be a list");
  const isGuardian = (approval) => Boolean(approval) && typeof approval === "object" && Object.hasOwn(approval, "guardian");
  const fromGuardian = approvals.filter(isGuardian);
  const fromSigners = approvals.filter((approval) => !isGuardian(approval));
  const needsGuardian = digests.guardian.chain !== null || digests.guardian.vault !== null;
  const needsSigners = digests.signers.chain !== null || digests.signers.vault !== null;
  if (fromGuardian.length !== (needsGuardian ? 1 : 0)) fail(needsGuardian ? "exactly one guardian approval is required" : "this plan needs no guardian approval");
  if (!needsSigners && fromSigners.length) fail("this plan needs no signer approval");
  return Object.freeze({
    ...digests,
    guardianApproval: needsGuardian ? verifyGuardian(digests, fromGuardian[0]) : null,
    signerApprovals: needsSigners ? verifySigners(digests, fromSigners) : [],
  });
}
