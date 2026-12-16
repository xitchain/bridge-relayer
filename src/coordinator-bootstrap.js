import { constants as fsConstants } from "node:fs";
import { open as openDefault } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { getAddress } from "ethers";

import { createApprovalRetirementVerifier } from "./approval-retirement.js";
import { runApprovalOnlyCycle } from "./coordinator.js";
import { CronosRpcQuorum } from "./cronos-rpc.js";
import { XitcoinRpcQuorum } from "./xitcoin-rpc.js";
import { createCredentialedSignerClients } from "./coordinator-transport.js";
import { connectBoundedCronosProviders } from "./cronos-source.js";
import { connectXitcoinClients, decodeXitcoinOutboundBlock, decodeXitcoinOutboundTransaction } from "./network.js";
import { normalizeBytes32, validateRouteId } from "./protocol.js";
import { verifyPinnedRelease } from "./release.js";
import { RelayStore } from "./store.js";
import { CronosFinalizedWatcher, XitcoinFinalizedWatcher } from "./watchers.js";
import { NETWORK } from "./network-identity.js";

const MAXIMUM_CONFIG_BYTES = 65_536;
const RELEASE = /^[0-9a-f]{40}$/;

function object(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value;
}

function keys(value, allowed, label) {
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw new Error(`${label} contains unsupported fields`);
  return value;
}

function text(value, label) {
  const result = String(value ?? "").trim();
  if (!result) throw new Error(`${label} is required`);
  return result;
}

function integer(value, label, minimum = 1, maximum = Number.MAX_SAFE_INTEGER) {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < minimum || result > maximum) throw new Error(`${label} is invalid`);
  return result;
}

function absolute(value, label) {
  const result = text(value, label);
  if (!isAbsolute(result) || result.includes("/../") || result.endsWith("/..")) throw new Error(`${label} must be absolute and normalized`);
  return result;
}

function urls(value, label) {
  if (!Array.isArray(value) || value.length < 2) throw new Error(`${label} require two independent origins`);
  return value.map((item) => text(item, `${label} URL`));
}

export function validateCoordinatorConfig(input) {
  const config = keys(object(input, "coordinator config"), ["version", "mode", "releaseCommit", "statePath", "cycleIntervalMs", "approvalWindowSeconds", "maximumApprovals", "startHeights", "policy", "authorizedSigners", "signers", "cronos", "xitcoin"], "coordinator config");
  if (config.version !== 1 || config.mode !== "approval_only") throw new Error("coordinator mode is not approval-only");
  const releaseCommit = text(config.releaseCommit, "release commit");
  if (!RELEASE.test(releaseCommit)) throw new Error("release commit is invalid");
  const policy = keys(object(config.policy, "policy"), ["routeId", "cronosRouteId", "cronosChainId", "cronosVault", "signerSetVersion", "maximumAmount"], "policy");
  const routeId = validateRouteId(policy.routeId);
  if (routeId !== NETWORK.routeId) throw new Error("route is not the route of this network");
  const cronosRouteId = normalizeBytes32(policy.cronosRouteId);
  if (cronosRouteId !== NETWORK.routeId) throw new Error("Cronos route is not canonical");
  const cronosChainId = integer(policy.cronosChainId, "Cronos chain ID");
  if (cronosChainId !== NETWORK.cronosChainId) throw new Error("Cronos chain ID is not the one of this network");
  // The signers' amount ceiling (their policy.maximumAmount): the coordinator
  // applies the signers' policy before it asks them (coordinator.js).
  const maximumAmount = text(policy.maximumAmount, "maximum amount");
  if (!/^[1-9][0-9]{0,77}$/.test(maximumAmount)) throw new Error("maximum amount is invalid");
  const xitcoin = keys(object(config.xitcoin, "Xitcoin config"), ["rpcUrls", "restUrls", "chainId", "safetyLag", "maxBatch", "allowLoopbackHttp"], "Xitcoin config");
  if (xitcoin.chainId !== NETWORK.xitcoinChainId) throw new Error("Xitcoin chain ID is not the one of this network");
  const signers = Array.isArray(config.signers) ? config.signers.map((signer) => ({ identity: text(signer?.identity, "signer identity"), url: text(signer?.url, "signer URL") })) : [];
  if (signers.length !== 3) throw new Error("exactly three signer transports are required");
  const authorizedSigners = Array.isArray(config.authorizedSigners) ? config.authorizedSigners.map(getAddress) : [];
  if (authorizedSigners.length !== 3 || new Set(authorizedSigners.map((item) => item.toLowerCase())).size !== 3) throw new Error("exactly three distinct authorized signers are required");
  const cronos = keys(object(config.cronos, "Cronos config"), ["rpcUrls", "confirmations", "maxBatch"], "Cronos config");
  const startHeights = keys(object(config.startHeights, "start heights"), ["cronos", "xitcoin"], "start heights");
  // The REST API of the same operator as rpcUrls[i], for the destination reads
  // an approval re-issue needs (approval-retirement.js).
  const xitcoinRpcUrls = urls(xitcoin.rpcUrls, "Xitcoin RPCs"), xitcoinRestUrls = urls(xitcoin.restUrls, "Xitcoin REST APIs");
  if (xitcoinRestUrls.length !== xitcoinRpcUrls.length || xitcoinRpcUrls.length > 4) {
    throw new Error("Xitcoin REST URLs must pair with the RPC URLs (two to four origins)");
  }
  return Object.freeze({
    version: 1, mode: "approval_only", releaseCommit,
    statePath: absolute(config.statePath, "state path"),
    cycleIntervalMs: integer(config.cycleIntervalMs, "cycle interval", 1_000, 60_000),
    approvalWindowSeconds: integer(config.approvalWindowSeconds, "approval window", 1, 900),
    maximumApprovals: integer(config.maximumApprovals, "maximum approvals", 1, 100),
    startHeights: { cronos: integer(startHeights.cronos, "Cronos start height", 0), xitcoin: integer(startHeights.xitcoin, "Xitcoin start height", 0) },
    policy: { routeId, cronosRouteId, cronosChainId, cronosVault: getAddress(policy.cronosVault), signerSetVersion: integer(policy.signerSetVersion, "signer set version"), maximumAmount },
    authorizedSigners: Object.freeze(authorizedSigners), signers: Object.freeze(signers),
    cronos: { rpcUrls: urls(cronos.rpcUrls, "Cronos RPCs"), confirmations: integer(cronos.confirmations, "Cronos confirmations"), maxBatch: integer(cronos.maxBatch, "Cronos max batch", 1, 500) },
    xitcoin: { rpcUrls: xitcoinRpcUrls, restUrls: xitcoinRestUrls, chainId: xitcoin.chainId, safetyLag: integer(xitcoin.safetyLag, "Xitcoin safety lag", 0), maxBatch: integer(xitcoin.maxBatch, "Xitcoin max batch", 1, 100), allowLoopbackHttp: xitcoin.allowLoopbackHttp === true },
  });
}

// The running coordinator must be the pinned release: resolved path, root
// ownership, mode and trusted parents (release.js, as the submitter).
export async function verifyCoordinatorRelease(config, modulePath, options = {}) {
  const manifest = validateCoordinatorConfig(config);
  try {
    return await verifyPinnedRelease({ releaseCommit: manifest.releaseCommit, modulePath, script: "coordinator-cli.js", ...options });
  } catch {
    throw new Error("coordinator release does not match its pinned manifest");
  }
}

export async function loadCoordinatorConfig(path, { open = openDefault, expectedOwnerUid = 0 } = {}) {
  let handle;
  try {
    handle = await open(absolute(path, "coordinator config path"), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.uid !== expectedOwnerUid || (metadata.mode & 0o022) !== 0 || metadata.size < 1 || metadata.size > MAXIMUM_CONFIG_BYTES) throw new Error();
    const body = await handle.readFile({ encoding: "utf8" });
    if (Buffer.byteLength(body) > MAXIMUM_CONFIG_BYTES) throw new Error();
    return validateCoordinatorConfig(JSON.parse(body));
  } catch {
    throw new Error("coordinator configuration could not be loaded");
  } finally {
    await handle?.close();
  }
}

export class SignerPolicyMismatch extends Error {
  constructor(code) { super(code); this.name = "SignerPolicyMismatch"; this.code = code; }
}

// Before starting, every signer that answers must apply the coordinator's own
// amount ceiling and accept its approval window, and at least two must answer
// (the approval threshold). A signer that does not answer is checked when it
// next restarts the coordinator; one that answers differently stops it.
export async function verifySignerPolicies({ clients, maximumAmount, approvalWindowSeconds, threshold = 2 }) {
  const answers = await Promise.allSettled(clients.map((client) => client.policy()));
  let matching = 0;
  for (const answer of answers) {
    if (answer.status !== "fulfilled") continue;
    if (answer.value.maximumAmount !== maximumAmount) throw new SignerPolicyMismatch("signer_maximum_amount_mismatch");
    if (answer.value.maximumDeadlineSeconds < approvalWindowSeconds) throw new SignerPolicyMismatch("signer_deadline_window_too_short");
    matching += 1;
  }
  if (matching < threshold) throw new SignerPolicyMismatch("signer_policy_unavailable");
  return matching;
}

export async function buildApprovalOnlyCoordinator(config, { credentialsDirectory,
  connectCronos = connectBoundedCronosProviders, connectXitcoin = connectXitcoinClients,
  makeCronosWatcher = (options) => new CronosFinalizedWatcher(options), makeXitcoinWatcher = (options) => new XitcoinFinalizedWatcher(options),
  makeSignerClients = createCredentialedSignerClients, makeStore = (path) => new RelayStore(path), runCycle = runApprovalOnlyCycle,
  makeRetirementVerifier = (options) => createApprovalRetirementVerifier({
    cronos: new CronosRpcQuorum({ urls: options.cronosRpcUrls }),
    xitcoin: new XitcoinRpcQuorum({ origins: options.xitcoinOrigins, allowLoopbackHttp: options.allowLoopbackHttp }),
    cronosVault: options.cronosVault, cronosChainId: options.cronosChainId, cronosConfirmations: options.cronosConfirmations }),
} = {}) {
  const manifest = validateCoordinatorConfig(config);
  const credentialRoot = absolute(credentialsDirectory, "credentials directory");
  const [providers, xitcoinClients, signerClients] = await Promise.all([
    connectCronos({ urls: manifest.cronos.rpcUrls, chainId: manifest.policy.cronosChainId }),
    connectXitcoin({ urls: manifest.xitcoin.rpcUrls, chainId: manifest.xitcoin.chainId, allowHttp: manifest.xitcoin.allowLoopbackHttp, decodeBlock: decodeXitcoinOutboundBlock, decodeTransaction: decodeXitcoinOutboundTransaction }),
    makeSignerClients({ signers: manifest.signers, credentialsDirectory: credentialRoot }),
  ]);
  await verifySignerPolicies({ clients: signerClients, maximumAmount: manifest.policy.maximumAmount, approvalWindowSeconds: manifest.approvalWindowSeconds });
  const cronosWatcher = makeCronosWatcher({ providers, vault: manifest.policy.cronosVault, routeId: manifest.policy.cronosRouteId, confirmations: manifest.cronos.confirmations, maxBatch: manifest.cronos.maxBatch });
  const xitcoinWatcher = makeXitcoinWatcher({ clients: xitcoinClients, chainId: manifest.xitcoin.chainId, routeId: manifest.policy.routeId, safetyLag: manifest.xitcoin.safetyLag, maxBatch: manifest.xitcoin.maxBatch });
  const verifyRetired = makeRetirementVerifier({ cronosRpcUrls: manifest.cronos.rpcUrls, cronosVault: manifest.policy.cronosVault,
    cronosChainId: manifest.policy.cronosChainId, cronosConfirmations: manifest.cronos.confirmations,
    xitcoinOrigins: manifest.xitcoin.rpcUrls.map((rpcUrl, index) => ({ rpcUrl, restUrl: manifest.xitcoin.restUrls[index] })),
    allowLoopbackHttp: manifest.xitcoin.allowLoopbackHttp });
  const store = makeStore(manifest.statePath);
  return Object.freeze({ manifest, async runOnce() { return runCycle({ store, cronosWatcher, xitcoinWatcher, clients: signerClients, verifyRetired, authorizedSigners: manifest.authorizedSigners, routeId: manifest.policy.routeId, cronosRouteId: manifest.policy.cronosRouteId, cronosChainId: manifest.policy.cronosChainId, cronosVault: manifest.policy.cronosVault, xitcoinChainId: manifest.xitcoin.chainId, maximumAmount: manifest.policy.maximumAmount, signerSetVersion: manifest.policy.signerSetVersion, approvalWindowSeconds: manifest.approvalWindowSeconds, startHeights: manifest.startHeights, maxBatches: { cronos: manifest.cronos.maxBatch, xitcoin: manifest.xitcoin.maxBatch }, maximumApprovals: manifest.maximumApprovals }); }, close() { store.close(); } });
}
