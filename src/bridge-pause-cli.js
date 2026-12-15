#!/usr/bin/env node
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Interface, getAddress } from "ethers";

import { MAX_PAUSE_WINDOW_SECONDS, PAUSE_PLAN_VERSION, describePause, signAsGuardian, signAsSigner, validatePausePlan, verifyPauseApprovals } from "./bridge-pause.js";
import { cronosRpc, hours, one, options, origins, readJson, readRoute, readVault as readVaultOrigins, routeConfigOf } from "./control-origins.js";
import { sameSigners } from "./control-plan.js";
import { NETWORK } from "./network-identity.js";
import { createEncryptedKeystoreDigestSigner } from "./secure-keystore.js";
import { loadSignerConfig } from "./signer-bootstrap.js";

// Pausing and reopening the bridge (docs/BRIDGE_PAUSE.md):
//   status          read both sides from two origins each
//   prepare-pause   write a plan the guardian signs
//   prepare-resume  write a plan two signers sign, and the guardian for the
//                   vault when --vault-by guardian
//   sign-guardian   sign with the guardian's encrypted keystore (no network)
//   sign            sign on a signer host with its encrypted keystore (no network)
//   assemble        verify the approvals, print the chain command and the
//                   vault transaction or calldata
// No command sends a transaction or prints key material.

const VAULT = new Interface([
  "function paused() view returns (bool)",
  "function pausedByGuardian() view returns (bool)",
  "function signers() view returns (address[3])",
  "function guardian() view returns (address)",
  "function governanceNonce() view returns (uint256)",
  "function signerSetVersion() view returns (uint64)",
  "function limitIncreaseDelay() view returns (uint256)",
  "function queuedResume() view returns (uint256 queuedNonce, uint256 executableAt, uint8 state)",
  "function resume(uint256 nonce, uint256 deadline, bytes[] signatures)",
  "function executeResume(uint256 queuedNonce)",
]);
const QUEUE_STATES = ["none", "waiting", "ready", "expired"];
const SIDES = ["both", "xitcoin", "cronos"];

function usage() {
  const live = "--vault 0x.. --xitcoin-rest URL --xitcoin-rest URL --cronos-rpc URL --cronos-rpc URL";
  return [
    "usage:",
    `  bridge-pause-cli status ${live}`,
    `  bridge-pause-cli prepare-pause ${live} [--side both|xitcoin|cronos] [--valid-hours 12]`,
    `  bridge-pause-cli prepare-resume --vault-by guardian|signers ${live} [--side both|xitcoin|cronos] [--approval-hours 24] [--chain-window-hours 72]`,
    "  bridge-pause-cli sign-guardian /path/plan.json /path/keystore.json /path/keystore-password",
    "  bridge-pause-cli sign /path/plan.json /etc/xitcoin-bridge/signer-N.json   (inside the signer's systemd credentials)",
    "  bridge-pause-cli assemble /path/plan.json /path/approval.json [...]",
  ].join("\n");
}

function readVault(rpcUrls, vault) {
  return readVaultOrigins(rpcUrls, vault, VAULT, async (call) => {
    const queued = await call("queuedResume");
    return {
      paused: (await call("paused"))[0],
      pausedByGuardian: (await call("pausedByGuardian"))[0],
      signers: (await call("signers"))[0].map((value) => getAddress(value)),
      guardian: getAddress((await call("guardian"))[0]),
      nonce: (await call("governanceNonce"))[0].toString(),
      signerSetVersion: (await call("signerSetVersion"))[0].toString(),
      limitIncreaseDelay: (await call("limitIncreaseDelay"))[0].toString(),
      queuedResume: { nonce: queued.queuedNonce.toString(), executableAt: queued.executableAt.toString(), state: QUEUE_STATES[Number(queued.state)] ?? "unknown" },
    };
  });
}

// `side` limits the reads too: one side can be paused while the origins of
// the other are unreachable.
function liveOptions(opts, side) {
  const vault = getAddress(one(opts.vault, "vault"));
  return {
    vault,
    route: side === "cronos" ? null : origins(opts["xitcoin-rest"], "xitcoin-rest"),
    rpc: side === "xitcoin" ? null : origins(opts["cronos-rpc"], "cronos-rpc"),
  };
}

async function readLive({ vault, route, rpc }) {
  const [chain, onVault] = await Promise.all([route && readRoute(route), rpc && readVault(rpc, vault)]);
  return { chain, onVault };
}

function sideOption(opts) {
  const side = opts.side === undefined ? "both" : one(opts.side, "side");
  if (!SIDES.includes(side)) throw new Error("--side must be both, xitcoin or cronos");
  return side;
}

// The guardian account's next nonce and a gas price that stays valid while
// the base fee moves: the highest value of the origins, doubled.
async function guardianTransactionFields(rpcUrls, guardian, call) {
  const nonces = await Promise.all(rpcUrls.map(async (url) => BigInt(await cronosRpc(url, "eth_getTransactionCount", [guardian, "latest"]))));
  if (nonces.some((nonce) => nonce !== nonces[0])) throw new Error("Cronos origins disagree on the guardian's nonce: try again");
  const prices = await Promise.all(rpcUrls.map(async (url) => BigInt(await cronosRpc(url, "eth_gasPrice", []))));
  const highest = prices.reduce((left, right) => (left > right ? left : right));
  return { by: "guardian", call, guardian, accountNonce: nonces[0].toString(), gasPrice: (highest * 2n).toString() };
}

function planBase(action, vault) {
  return { version: PAUSE_PLAN_VERSION, action, network: NETWORK.mode, xitcoinChainId: NETWORK.xitcoinChainId, cronosChainId: NETWORK.cronosChainId, routeId: NETWORK.routeId, vault };
}

function writePlan(plan) {
  validatePausePlan(plan);
  process.stderr.write(`${JSON.stringify(describePause(plan), null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
}

async function preparePause(args) {
  const opts = options(args, usage());
  const side = sideOption(opts);
  const validHours = hours(opts["valid-hours"], "valid-hours", 12, MAX_PAUSE_WINDOW_SECONDS / 3600 - 1);
  const live = liveOptions(opts, side);
  const { chain, onVault } = await readLive(live);
  const now = Math.floor(Date.now() / 1000);
  // A vault that is paused without the guardian (deployed paused) is still
  // taken over by the guardian's pause.
  const pauseChain = chain !== null && !chain.paused;
  const pauseVault = onVault !== null && !onVault.pausedByGuardian;
  if (!pauseChain && !pauseVault) throw new Error("already paused");
  writePlan({
    ...planBase("pause", live.vault),
    chain: pauseChain ? { guardian: chain.guardian, nonce: String(now), expiresUnix: String(now + validHours * 3600) } : null,
    cronos: pauseVault ? await guardianTransactionFields(live.rpc, onVault.guardian, "pause") : null,
  });
}

async function prepareResume(args) {
  const opts = options(args, usage());
  const side = sideOption(opts);
  const vaultBy = side === "xitcoin" ? null : one(opts["vault-by"], "vault-by");
  if (vaultBy !== null && vaultBy !== "guardian" && vaultBy !== "signers") throw new Error("--vault-by must be guardian or signers");
  const approvalHours = hours(opts["approval-hours"], "approval-hours", 24, 168);
  const windowHours = hours(opts["chain-window-hours"], "chain-window-hours", 72, 720);
  const live = liveOptions(opts, side);
  const { chain, onVault } = await readLive(live);
  if (chain !== null && onVault !== null && !sameSigners(chain.bridge_signers, onVault.signers)) {
    throw new Error("the chain and the vault do not have the same signers: resolve that first");
  }
  const resumeChain = chain !== null && chain.paused;
  const resumeVault = onVault !== null && onVault.paused;
  if (!resumeChain && !resumeVault) throw new Error("not paused");
  if (resumeVault && vaultBy === "signers" && ["waiting", "ready"].includes(onVault.queuedResume.state)) throw new Error("a resume is already queued on the vault");
  const now = Math.floor(Date.now() / 1000);
  const deadline = now + approvalHours * 3600;
  // With a queued vault resume, the chain reopens when the vault can at the
  // earliest.
  const delay = resumeVault && vaultBy === "signers" ? Number(onVault.limitIncreaseDelay) : 0;
  let cronos = null;
  if (resumeVault && vaultBy === "guardian") cronos = await guardianTransactionFields(live.rpc, onVault.guardian, "unpause");
  else if (resumeVault) {
    cronos = { by: "signers", signers: onVault.signers, nonce: onVault.nonce, signerSetVersion: onVault.signerSetVersion, deadline: String(deadline) };
  }
  writePlan({
    ...planBase("resume", live.vault),
    chain: resumeChain ? {
      routeConfig: routeConfigOf(chain),
      nonce: (BigInt(chain.control_nonce) + 1n).toString(),
      notBeforeUnix: String(now + delay),
      expiresUnix: String(deadline + delay + windowHours * 3600),
    } : null,
    cronos,
  });
}

async function readPlan(path) {
  const plan = validatePausePlan(await readJson(path, "plan"));
  if (plan.network !== NETWORK.mode) throw new Error("the plan is for another network than XITCOIN_BRIDGE_NETWORK");
  return plan;
}

async function signGuardian(args) {
  if (args.length !== 3) throw new Error(usage());
  const [planPath, keystorePath, credentialPath] = args;
  const plan = await readPlan(planPath);
  const expectedAddress = plan.cronos?.guardian ?? plan.chain?.guardian;
  if (!expectedAddress) throw new Error("this plan has nothing for the guardian to sign");
  process.stderr.write(`${JSON.stringify({ signing: describePause(plan) }, null, 2)}\n`);
  const digestSigner = await createEncryptedKeystoreDigestSigner({
    keystorePath: resolve(keystorePath),
    credentialPath: resolve(credentialPath),
    expectedAddress,
    expectedCredentialOwnerUid: process.geteuid(),
  });
  process.stdout.write(`${JSON.stringify(await signAsGuardian(plan, digestSigner))}\n`);
}

async function sign(args) {
  if (args.length !== 2) throw new Error(usage());
  const [planPath, configPath] = args;
  const credentialsDirectory = process.env.CREDENTIALS_DIRECTORY;
  if (!credentialsDirectory) throw new Error("run inside the signer's systemd credentials (see docs/BRIDGE_PAUSE.md)");
  const plan = await readPlan(planPath);
  const config = await loadSignerConfig(configPath);
  if (getAddress(config.policy.cronosVault) !== getAddress(plan.vault)) throw new Error("the plan's vault is not this signer's vault");
  if (config.xitcoin.chainId !== plan.xitcoinChainId || config.policy.routeId !== plan.routeId) throw new Error("the plan is not for this signer's route");
  const digestSigner = await createEncryptedKeystoreDigestSigner({
    keystorePath: config.keystorePath,
    credentialPath: join(credentialsDirectory, "keystore-password"),
    expectedAddress: config.expectedAddress,
  });
  process.stderr.write(`${JSON.stringify({ approving: describePause(plan), as: config.identity, address: digestSigner.signerAddress }, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(await signAsSigner(plan, digestSigner))}\n`);
}

async function assemble(args) {
  if (args.length < 2 || args.length > 5) throw new Error(usage());
  const [planPath, ...approvalPaths] = args;
  const plan = await readPlan(planPath);
  const verified = verifyPauseApprovals(plan, await Promise.all(approvalPaths.map((path) => readJson(path, "approval"))));
  const quorum = verified.signerApprovals.slice(0, 2);
  let xitcoin = null;
  if (plan.chain !== null && plan.action === "pause") {
    xitcoin = { args: ["tx", "bridge", "pause-route", plan.routeId, plan.chain.nonce, plan.chain.expiresUnix, verified.guardianApproval.chainSignature.slice(2)] };
  } else if (plan.chain !== null) {
    xitcoin = { args: ["tx", "bridge", "resume-route", plan.routeId, plan.chain.nonce, plan.chain.notBeforeUnix, plan.chain.expiresUnix, ...quorum.map((item) => item.chainSignature.slice(2))] };
  }
  let cronos = null;
  if (plan.cronos?.by === "guardian") cronos = { rawTransaction: verified.guardianApproval.vaultTransaction };
  else if (plan.cronos?.by === "signers") {
    cronos = {
      to: getAddress(plan.vault),
      queue: VAULT.encodeFunctionData("resume", [BigInt(plan.cronos.nonce), BigInt(plan.cronos.deadline), quorum.map((item) => item.vaultSignature)]),
      execute: VAULT.encodeFunctionData("executeResume", [BigInt(plan.cronos.nonce)]),
    };
  }
  process.stdout.write(`${JSON.stringify({ summary: describePause(plan), xitcoin, cronos }, null, 2)}\n`);
}

async function status(args) {
  const { chain, onVault } = await readLive(liveOptions(options(args, usage()), "both"));
  const chainOpen = chain.enabled && !chain.paused;
  const open = [chainOpen, !onVault.paused];
  process.stdout.write(`${JSON.stringify({
    bridge: open.every(Boolean) ? "open" : open.some(Boolean) ? "partly_closed" : "closed",
    xitcoin: { paused: chain.paused, enabled: chain.enabled, controlNonce: chain.control_nonce },
    cronos: { paused: onVault.paused, pausedByGuardian: onVault.pausedByGuardian, queuedResume: onVault.queuedResume },
  }, null, 2)}\n`);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const commands = { status, "prepare-pause": preparePause, "prepare-resume": prepareResume, "sign-guardian": signGuardian, sign, assemble };
  if (!Object.hasOwn(commands, command ?? "")) throw new Error(usage());
  await commands[command](args);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
