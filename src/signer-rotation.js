import { createHash } from "node:crypto";

import { AbiCoder, TypedDataEncoder, getAddress, id, isAddress, keccak256, recoverAddress, toUtf8Bytes, concat, ZeroAddress } from "ethers";

import { NETWORKS } from "./network-identity.js";

// Replacing bridge signers touches two independent rule sets that the same
// three signer keys control:
// - Xitcoin: `update_route_config` with the new signers, approved by two
//   current signers (pos-chain x/bridge/types/control.go). Applied at once.
// - Cronos vault: `rotateSigners`, approved by two current signers with the
//   EIP-712 `Control` message, queued for `limitIncreaseDelay`, then executed
//   by anyone with `executeSignerRotation`.
// A rotation plan carries every value both approvals bind. Nothing in it is
// trusted: the digests are recomputed from its fields by whoever signs or
// checks, and signers refuse a plan that does not match their own pinned
// network, route and vault.

export const ROTATION_PLAN_VERSION = 1;
export const CHAIN_ACTION_UPDATE_ROUTE_CONFIG = "update_route_config";
export const VAULT_ACTION_ROTATE_SIGNERS = id("ROTATE_SIGNERS");
const CONTROL_DOMAIN_PREFIX = "xitcoin-bridge-control-v2";
const DEAD_ADDRESS = "0x000000000000000000000000000000000000dEaD";

const CONTROL_TYPES = Object.freeze({
  Control: [
    { name: "action", type: "bytes32" },
    { name: "payloadHash", type: "bytes32" },
    { name: "nonce", type: "uint256" },
    { name: "signerSetVersion", type: "uint64" },
    { name: "deadline", type: "uint256" },
  ],
});

const DECIMAL = /^(0|[1-9][0-9]*)$/;

function fail(message) {
  throw new Error(`rotation plan: ${message}`);
}

function exactKeys(value, allowed, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${label} must be an object`);
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(`${label} has an unexpected field ${key}`);
  for (const key of allowed) if (!Object.hasOwn(value, key)) fail(`${label} is missing ${key}`);
  return value;
}

function decimal(value, label, { positive = true } = {}) {
  if (typeof value !== "string" || !DECIMAL.test(value)) fail(`${label} must be a canonical decimal string`);
  const number = BigInt(value);
  if (positive && number <= 0n) fail(`${label} must be positive`);
  return number;
}

function unix(value, label) {
  const number = decimal(value, label);
  if (number > BigInt(Number.MAX_SAFE_INTEGER)) fail(`${label} is too large`);
  return Number(number);
}

// Addresses are kept exactly as written: the chain's payload hash covers the
// strings, so a plan must carry the bytes that will be submitted.
function exactAddress(value, label) {
  if (typeof value !== "string" || value !== value.trim() || !isAddress(value) || !/^0x[0-9a-fA-F]{40}$/.test(value)) {
    fail(`${label} must be a 0x address`);
  }
  const canonical = getAddress(value);
  if (canonical === ZeroAddress || canonical === getAddress(DEAD_ADDRESS)) fail(`${label} must not be the zero or dead address`);
  return value;
}

function signerSet(values, label) {
  if (!Array.isArray(values) || values.length !== 3) fail(`${label} must list exactly three signers`);
  const exact = values.map((value, index) => exactAddress(value, `${label}[${index}]`));
  if (new Set(exact.map((value) => getAddress(value))).size !== 3) fail(`${label} must be three distinct addresses`);
  return exact;
}

function sameSet(left, right) {
  const a = left.map((value) => getAddress(value)).sort();
  const b = right.map((value) => getAddress(value)).sort();
  return a.every((value, index) => value === b[index]);
}

// Validates a plan's shape and invariants and returns it normalized. It never
// reads digests from the plan.
export function validateRotationPlan(input) {
  const plan = exactKeys(input, ["version", "network", "xitcoinChainId", "cronosChainId", "routeId", "vault", "currentSigners", "newSigners", "chain", "cronos"], "plan");
  if (plan.version !== ROTATION_PLAN_VERSION) fail("version is unsupported");
  if (typeof plan.network !== "string" || !Object.hasOwn(NETWORKS, plan.network)) fail("network must be testnet or mainnet");
  const network = NETWORKS[plan.network];
  if (plan.xitcoinChainId !== network.xitcoinChainId) fail("Xitcoin chain ID is not the one of this network");
  if (plan.cronosChainId !== network.cronosChainId) fail("Cronos chain ID is not the one of this network");
  if (plan.routeId !== network.routeId) fail("route ID is not the route of this network");
  const vault = exactAddress(plan.vault, "vault");
  const currentSigners = signerSet(plan.currentSigners, "current signers");
  const newSigners = signerSet(plan.newSigners, "new signers");
  if (sameSet(currentSigners, newSigners)) fail("new signers are the current signers");

  const chain = exactKeys(plan.chain, ["routeConfig", "nonce", "notBeforeUnix", "expiresUnix"], "chain");
  const config = exactKeys(chain.routeConfig, ["route_id", "bridge_signers", "guardian", "max_transfer_amount", "daily_limit", "max_outstanding_amount", "enabled", "source_chain_id"], "chain route config");
  if (config.route_id !== plan.routeId) fail("chain route config is not for this route");
  const configSigners = signerSet(config.bridge_signers, "chain route config signers");
  if (!sameSet(configSigners, currentSigners)) fail("chain route config signers are not the current signers");
  const chainGuardian = exactAddress(config.guardian, "chain guardian");
  decimal(config.max_transfer_amount, "max transfer amount");
  decimal(config.daily_limit, "daily limit");
  decimal(config.max_outstanding_amount, "max outstanding amount");
  if (typeof config.enabled !== "boolean") fail("chain route enabled must be a boolean");
  if (config.source_chain_id !== network.cronosChainIdText) fail("chain route source chain is not Cronos of this network");
  const notBeforeUnix = unix(chain.notBeforeUnix, "chain not-before");
  const expiresUnix = unix(chain.expiresUnix, "chain expiry");
  if (expiresUnix <= notBeforeUnix) fail("chain expiry must follow its not-before time");
  decimal(chain.nonce, "chain control nonce");

  const cronos = exactKeys(plan.cronos, ["nonce", "signerSetVersion", "deadline", "guardian", "recoveryAdmin"], "Cronos");
  decimal(cronos.nonce, "vault governance nonce", { positive: false });
  decimal(cronos.signerSetVersion, "vault signer set version");
  decimal(cronos.deadline, "vault approval deadline");
  const vaultGuardian = exactAddress(cronos.guardian, "vault guardian");
  const recoveryAdmin = exactAddress(cronos.recoveryAdmin, "vault recovery admin");
  for (const signer of newSigners) {
    const canonical = getAddress(signer);
    if (canonical === getAddress(chainGuardian)) fail("a new signer is the chain guardian");
    if (canonical === getAddress(vaultGuardian)) fail("a new signer is the vault guardian");
    if (canonical === getAddress(recoveryAdmin)) fail("a new signer is the vault recovery admin");
    if (canonical === getAddress(vault)) fail("a new signer is the vault");
  }
  return Object.freeze({ ...plan, vault, currentSigners, newSigners });
}

// The route configuration exactly as the chain encodes it (Go encoding/json,
// struct field order, source_chain_id omitted when empty).
export function nextRouteConfig(plan) {
  const config = plan.chain.routeConfig;
  const next = {
    route_id: config.route_id,
    bridge_signers: [...plan.newSigners],
    guardian: config.guardian,
    max_transfer_amount: config.max_transfer_amount,
    daily_limit: config.daily_limit,
    max_outstanding_amount: config.max_outstanding_amount,
    enabled: config.enabled,
  };
  if (config.source_chain_id) next.source_chain_id = config.source_chain_id;
  return next;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest();
}

export function routeConfigPayloadHash(config) {
  return `0x${sha256(Buffer.from(JSON.stringify(config), "utf8")).toString("hex")}`;
}

// keccak256(domain || sha256(domain \0 route \0 action \0 payload \0 nonce \0 notBefore \0 expires)).
export function chainControlDigest({ xitcoinChainId, routeId, action, payloadHash, nonce, notBeforeUnix, expiresUnix }) {
  const domain = `${CONTROL_DOMAIN_PREFIX}/${xitcoinChainId}`;
  const controlId = sha256(Buffer.from([
    domain,
    routeId,
    action,
    String(payloadHash).trim().toLowerCase(),
    String(nonce),
    String(notBeforeUnix),
    String(expiresUnix),
  ].join("\x00"), "utf8"));
  return keccak256(concat([toUtf8Bytes(domain), controlId]));
}

export function vaultSignersPayloadHash(signers) {
  return keccak256(AbiCoder.defaultAbiCoder().encode(["address[3]"], [signers.map((value) => getAddress(value))]));
}

export function vaultControlDigest({ cronosChainId, vault, payloadHash, nonce, signerSetVersion, deadline }) {
  return TypedDataEncoder.hash(
    { name: "Xitcoin Cronos Bridge Vault", version: "1", chainId: cronosChainId, verifyingContract: getAddress(vault) },
    CONTROL_TYPES,
    { action: VAULT_ACTION_ROTATE_SIGNERS, payloadHash, nonce: BigInt(nonce), signerSetVersion: BigInt(signerSetVersion), deadline: BigInt(deadline) },
  );
}

// Everything a signer approves, recomputed from the plan's fields.
export function rotationDigests(input) {
  const plan = validateRotationPlan(input);
  const config = nextRouteConfig(plan);
  const chainPayloadHash = routeConfigPayloadHash(config);
  const chain = chainControlDigest({
    xitcoinChainId: plan.xitcoinChainId,
    routeId: plan.routeId,
    action: CHAIN_ACTION_UPDATE_ROUTE_CONFIG,
    payloadHash: chainPayloadHash,
    nonce: plan.chain.nonce,
    notBeforeUnix: plan.chain.notBeforeUnix,
    expiresUnix: plan.chain.expiresUnix,
  });
  const vaultPayloadHash = vaultSignersPayloadHash(plan.newSigners);
  const vault = vaultControlDigest({
    cronosChainId: plan.cronosChainId,
    vault: plan.vault,
    payloadHash: vaultPayloadHash,
    nonce: plan.cronos.nonce,
    signerSetVersion: plan.cronos.signerSetVersion,
    deadline: plan.cronos.deadline,
  });
  return Object.freeze({ plan, nextConfig: config, chainPayloadHash, chainDigest: chain, vaultPayloadHash, vaultDigest: vault });
}

// A human summary a signer reads before approving. No secret is involved.
export function describeRotation(input) {
  const { plan } = rotationDigests(input);
  const removed = plan.currentSigners.filter((value) => !plan.newSigners.some((next) => getAddress(next) === getAddress(value)));
  const added = plan.newSigners.filter((value) => !plan.currentSigners.some((current) => getAddress(current) === getAddress(value)));
  return {
    network: plan.network,
    xitcoinChainId: plan.xitcoinChainId,
    cronosChainId: plan.cronosChainId,
    vault: getAddress(plan.vault),
    removed: removed.map((value) => getAddress(value)),
    added: added.map((value) => getAddress(value)),
    chainNonce: plan.chain.nonce,
    chainValidFrom: new Date(Number(plan.chain.notBeforeUnix) * 1000).toISOString(),
    chainValidUntil: new Date(Number(plan.chain.expiresUnix) * 1000).toISOString(),
    vaultNonce: plan.cronos.nonce,
    vaultSignerSetVersion: plan.cronos.signerSetVersion,
    vaultApprovalDeadline: new Date(Number(plan.cronos.deadline) * 1000).toISOString(),
  };
}

function recovered(digest, signature) {
  try {
    return getAddress(recoverAddress(digest, signature));
  } catch {
    return null;
  }
}

// Checks a set of approvals against the plan: each must come from a current
// signer, cover both digests, and the set must hold two distinct signers.
export function verifyRotationApprovals(input, approvals) {
  const digests = rotationDigests(input);
  if (!Array.isArray(approvals) || approvals.length < 2 || approvals.length > 3) fail("two or three approvals are required");
  const current = new Set(digests.plan.currentSigners.map((value) => getAddress(value)));
  const seen = new Set();
  const accepted = [];
  for (const approval of approvals) {
    exactKeys(approval, ["signer", "chainSignature", "vaultSignature"], "approval");
    const signer = getAddress(exactAddress(approval.signer, "approval signer"));
    if (!current.has(signer)) fail(`approval from ${signer} is not from a current signer`);
    if (seen.has(signer)) fail(`duplicate approval from ${signer}`);
    if (recovered(digests.chainDigest, approval.chainSignature) !== signer) fail(`chain approval of ${signer} does not match the plan`);
    if (recovered(digests.vaultDigest, approval.vaultSignature) !== signer) fail(`vault approval of ${signer} does not match the plan`);
    seen.add(signer);
    accepted.push({ signer, chainSignature: approval.chainSignature, vaultSignature: approval.vaultSignature });
  }
  return Object.freeze({ ...digests, approvals: accepted });
}

// Signs both digests with a loaded digest signer (secure-keystore.js). The
// signer must be one of the plan's current signers.
export async function signRotation(input, digestSigner) {
  const digests = rotationDigests(input);
  const signer = getAddress(digestSigner.signerAddress);
  if (!digests.plan.currentSigners.some((value) => getAddress(value) === signer)) fail("this key is not one of the current signers");
  const chainSignature = await digestSigner.signDigest(digests.chainDigest);
  const vaultSignature = await digestSigner.signDigest(digests.vaultDigest);
  if (recovered(digests.chainDigest, chainSignature) !== signer || recovered(digests.vaultDigest, vaultSignature) !== signer) {
    fail("signature check failed");
  }
  return { signer, chainSignature, vaultSignature };
}
