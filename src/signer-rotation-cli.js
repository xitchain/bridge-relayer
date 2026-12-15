#!/usr/bin/env node
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Interface, getAddress } from "ethers";

import { hours, one, options, origins, readJson, readRoute, readVault as readVaultOrigins, routeConfigOf } from "./control-origins.js";
import { sameSigners } from "./control-plan.js";
import { NETWORK } from "./network-identity.js";
import { createEncryptedKeystoreDigestSigner } from "./secure-keystore.js";
import { loadSignerConfig } from "./signer-bootstrap.js";
import {
  ROTATION_PLAN_VERSION,
  describeRotation,
  signRotation,
  validateRotationPlan,
  verifyRotationApprovals,
} from "./signer-rotation.js";

// Bridge signer rotation, in four steps (docs/SIGNER_ROTATION.md):
//   prepare  read the live route and vault from two origins each, write a plan
//   sign     on each current signer host, as that signer's service identity,
//            approve the plan with the encrypted keystore (no network access)
//   assemble verify two approvals, print the chain command and vault calldata
//   check    read the live route and vault again and report where it stands
// No command sends a transaction or prints key material.

const VAULT = new Interface([
  "function signers() view returns (address[3])",
  "function guardian() view returns (address)",
  "function recoveryAdmin() view returns (address)",
  "function governanceNonce() view returns (uint256)",
  "function signerSetVersion() view returns (uint64)",
  "function limitIncreaseDelay() view returns (uint256)",
  "function ACTION_ROTATE_SIGNERS() view returns (bytes32)",
  "function queuedSignerRotation() view returns (address[3] newSigners, uint256 queuedNonce, uint256 executableAt, uint8 state)",
  "function rotateSigners(address[3] newSigners, uint256 nonce, uint256 deadline, bytes[] signatures)",
  "function executeSignerRotation(uint256 queuedNonce)",
]);
const QUEUE_STATES = ["none", "waiting", "ready", "expired"];

function usage() {
  return [
    "usage:",
    "  signer-rotation-cli prepare --new 0x..,0x..,0x.. --vault 0x.. --xitcoin-rest URL --xitcoin-rest URL --cronos-rpc URL --cronos-rpc URL [--approval-hours 24] [--chain-window-hours 72]",
    "  signer-rotation-cli sign /path/plan.json /etc/xitcoin-bridge/signer-N.json   (inside the signer's systemd credentials)",
    "  signer-rotation-cli assemble /path/plan.json /path/approval-a.json /path/approval-b.json [/path/approval-c.json]",
    "  signer-rotation-cli check /path/plan.json --xitcoin-rest URL --xitcoin-rest URL --cronos-rpc URL --cronos-rpc URL",
  ].join("\n");
}

function readVault(rpcUrls, vault) {
  return readVaultOrigins(rpcUrls, vault, VAULT, async (call) => {
    const [signers] = await call("signers");
    const [guardian] = await call("guardian");
    const [recoveryAdmin] = await call("recoveryAdmin");
    const [nonce] = await call("governanceNonce");
    const [version] = await call("signerSetVersion");
    const [delay] = await call("limitIncreaseDelay");
    const [action] = await call("ACTION_ROTATE_SIGNERS");
    const queued = await call("queuedSignerRotation");
    return {
      signers: signers.map((value) => getAddress(value)),
      guardian: getAddress(guardian),
      recoveryAdmin: getAddress(recoveryAdmin),
      nonce: nonce.toString(),
      signerSetVersion: version.toString(),
      limitIncreaseDelay: delay.toString(),
      action,
      queued: {
        newSigners: queued.newSigners.map((value) => getAddress(value)),
        nonce: queued.queuedNonce.toString(),
        executableAt: queued.executableAt.toString(),
        state: QUEUE_STATES[Number(queued.state)] ?? "unknown",
      },
    };
  });
}

async function prepare(args) {
  const opts = options(args, usage());
  const restUrls = origins(opts["xitcoin-rest"], "xitcoin-rest");
  const rpcUrls = origins(opts["cronos-rpc"], "cronos-rpc");
  const vault = getAddress(one(opts.vault, "vault"));
  const newSigners = one(opts.new, "new").split(",");
  const approvalHours = hours(opts["approval-hours"], "approval-hours", 24, 168);
  const windowHours = hours(opts["chain-window-hours"], "chain-window-hours", 72, 720);

  const [route, onVault] = await Promise.all([readRoute(restUrls), readVault(rpcUrls, vault)]);
  if (!sameSigners(route.bridge_signers, onVault.signers)) throw new Error("the chain and the vault do not have the same signers: resolve that first");
  if (onVault.queued.state === "waiting" || onVault.queued.state === "ready") throw new Error("a signer rotation is already queued on the vault");
  const now = Math.floor(Date.now() / 1000);
  const deadline = now + approvalHours * 3600;
  // The chain update must not apply before the vault rotation can execute:
  // it becomes valid when the vault queue is ready at the earliest.
  const notBefore = now + Number(onVault.limitIncreaseDelay);
  const plan = {
    version: ROTATION_PLAN_VERSION,
    network: NETWORK.mode,
    xitcoinChainId: NETWORK.xitcoinChainId,
    cronosChainId: NETWORK.cronosChainId,
    routeId: NETWORK.routeId,
    vault,
    currentSigners: route.bridge_signers,
    newSigners,
    chain: {
      routeConfig: routeConfigOf(route),
      nonce: (BigInt(route.control_nonce) + 1n).toString(),
      notBeforeUnix: String(notBefore),
      expiresUnix: String(deadline + Number(onVault.limitIncreaseDelay) + windowHours * 3600),
    },
    cronos: {
      nonce: onVault.nonce,
      signerSetVersion: onVault.signerSetVersion,
      deadline: String(deadline),
      guardian: onVault.guardian,
      recoveryAdmin: onVault.recoveryAdmin,
    },
  };
  validateRotationPlan(plan);
  process.stderr.write(`${JSON.stringify(describeRotation(plan), null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
}

async function sign(args) {
  if (args.length !== 2) throw new Error(usage());
  const [planPath, configPath] = args;
  const credentialsDirectory = process.env.CREDENTIALS_DIRECTORY;
  if (!credentialsDirectory) throw new Error("run inside the signer's systemd credentials (see docs/SIGNER_ROTATION.md)");
  const plan = validateRotationPlan(await readJson(planPath, "plan"));
  const config = await loadSignerConfig(configPath);
  if (getAddress(config.policy.cronosVault) !== getAddress(plan.vault)) throw new Error("the plan's vault is not this signer's vault");
  if (config.xitcoin.chainId !== plan.xitcoinChainId || config.policy.routeId !== plan.routeId) throw new Error("the plan is not for this signer's route");
  const digestSigner = await createEncryptedKeystoreDigestSigner({
    keystorePath: config.keystorePath,
    credentialPath: join(credentialsDirectory, "keystore-password"),
    expectedAddress: config.expectedAddress,
  });
  process.stderr.write(`${JSON.stringify({ approving: describeRotation(plan), as: config.identity, address: digestSigner.signerAddress }, null, 2)}\n`);
  const approval = await signRotation(plan, digestSigner);
  process.stdout.write(`${JSON.stringify(approval)}\n`);
}

async function assemble(args) {
  if (args.length < 3 || args.length > 4) throw new Error(usage());
  const [planPath, ...approvalPaths] = args;
  const plan = await readJson(planPath, "plan");
  const approvals = await Promise.all(approvalPaths.map((path) => readJson(path, "approval")));
  const verified = verifyRotationApprovals(plan, approvals);
  const quorum = verified.approvals.slice(0, 2);
  const config = verified.nextConfig;
  process.stdout.write(`${JSON.stringify({
    summary: describeRotation(plan),
    approvedBy: verified.approvals.map((item) => item.signer),
    xitcoin: {
      note: "submit with any funded account once chain not-before has passed, right after the vault rotation executes",
      args: [
        "tx", "bridge", "update-route", config.route_id,
        ...config.bridge_signers, config.guardian,
        config.max_transfer_amount, config.daily_limit, config.max_outstanding_amount,
        String(config.enabled), verified.plan.chain.nonce, verified.plan.chain.notBeforeUnix, verified.plan.chain.expiresUnix,
        ...quorum.map((item) => item.chainSignature.slice(2)),
      ],
    },
    cronos: {
      to: getAddress(verified.plan.vault),
      queue: VAULT.encodeFunctionData("rotateSigners", [
        verified.plan.newSigners.map((value) => getAddress(value)),
        BigInt(verified.plan.cronos.nonce),
        BigInt(verified.plan.cronos.deadline),
        quorum.map((item) => item.vaultSignature),
      ]),
      execute: VAULT.encodeFunctionData("executeSignerRotation", [BigInt(verified.plan.cronos.nonce)]),
    },
  }, null, 2)}\n`);
}

async function check(args) {
  const [planPath, ...rest] = args;
  if (!planPath) throw new Error(usage());
  const plan = validateRotationPlan(await readJson(planPath, "plan"));
  const opts = options(rest, usage());
  const [route, onVault] = await Promise.all([
    readRoute(origins(opts["xitcoin-rest"], "xitcoin-rest")),
    readVault(origins(opts["cronos-rpc"], "cronos-rpc"), plan.vault),
  ]);
  const chainDone = sameSigners(route.bridge_signers, plan.newSigners);
  const vaultDone = sameSigners(onVault.signers, plan.newSigners);
  const queued = sameSigners(onVault.queued.newSigners, plan.newSigners) ? onVault.queued : null;
  let stage = "not_started";
  if (chainDone && vaultDone) stage = "done";
  else if (vaultDone) stage = "vault_rotated_chain_pending";
  else if (chainDone) stage = "chain_rotated_vault_pending";
  else if (queued?.state === "waiting") stage = "vault_queued_waiting";
  else if (queued?.state === "ready") stage = "vault_queued_ready";
  process.stdout.write(`${JSON.stringify({
    stage,
    chain: { signers: route.bridge_signers, signerSetVersion: route.signer_set_version, controlNonce: route.control_nonce, paused: route.paused },
    vault: { signers: onVault.signers, signerSetVersion: onVault.signerSetVersion, governanceNonce: onVault.nonce, queued: onVault.queued },
  }, null, 2)}\n`);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const commands = { prepare, sign, assemble, check };
  if (!Object.hasOwn(commands, command ?? "")) throw new Error(usage());
  await commands[command](args);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
