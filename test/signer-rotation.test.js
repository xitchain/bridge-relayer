import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Interface, SigningKey, Wallet, computeAddress, encryptKeystoreJsonSync, getAddress } from "ethers";

import { NETWORK } from "../src/network-identity.js";
import { createEncryptedKeystoreDigestSigner } from "../src/secure-keystore.js";
import {
  chainControlDigest,
  describeRotation,
  nextRouteConfig,
  rotationDigests,
  routeConfigPayloadHash,
  signRotation,
  validateRotationPlan,
  verifyRotationApprovals,
} from "../src/signer-rotation.js";
import { MAIN_GOVERNANCE, compile, deployBridge, evmAvailability, localAddress, localKeys, signedCall, startAnvil, startProxy } from "./evm/harness.js";

const cli = fileURLToPath(new URL("../src/signer-rotation-cli.js", import.meta.url));
const key = (n) => new SigningKey(`0x${n.toString(16).padStart(64, "0")}`);
const signerKeys = [key(0x11), key(0x12), key(0x13)];
const replacement = key(0x14);
const address = (signingKey) => computeAddress(signingKey.publicKey);
const digestSigner = (signingKey) => ({
  signerAddress: address(signingKey),
  async signDigest(digest) { return signingKey.sign(digest).serialized; },
});

function plan(overrides = {}) {
  const current = signerKeys.map(address);
  return {
    version: 1,
    network: NETWORK.mode,
    xitcoinChainId: NETWORK.xitcoinChainId,
    cronosChainId: NETWORK.cronosChainId,
    routeId: NETWORK.routeId,
    vault: "0x3C303F0dEe15E533B1f29CC51fc06d59Bd4EFd65",
    currentSigners: current,
    newSigners: [current[0], current[1], address(replacement)],
    chain: {
      routeConfig: {
        route_id: NETWORK.routeId,
        bridge_signers: current,
        guardian: localAddress(localKeys.guardian),
        max_transfer_amount: "25000000000000000000000",
        daily_limit: "100000000000000000000000",
        max_outstanding_amount: "42000000000000000000000000",
        enabled: true,
        source_chain_id: NETWORK.cronosChainIdText,
      },
      nonce: "4",
      notBeforeUnix: "1765800000",
      expiresUnix: "1766059200",
    },
    cronos: {
      nonce: "0",
      signerSetVersion: "1",
      deadline: "1765900000",
      guardian: localAddress(localKeys.guardian),
      recoveryAdmin: localAddress(localKeys.recovery),
    },
    ...overrides,
  };
}

test("chain digest matches the pos-chain implementation", { skip: NETWORK.mode !== "testnet" }, () => {
  // Computed with pos-chain x/bridge/types RouteConfigPayloadHash and ControlDigest (main 6464ae7).
  const config = {
    route_id: "0x1e886fc052308af260c6060c2064362760ece341f8ee0ca1f77d1b7f20dbc0e7",
    bridge_signers: ["0x6d1a4d2b90b3ea69d36c0231fe9d482ffeb1574e", "0x1a637ffcd288511005eacceb8cbbd180a8b23df2", "0x2B5AD5c4795c026514f8317c7a215E218DcCD6cF"],
    guardian: "0xcb1674f8edd69b823bfabd735217adddfc911499",
    max_transfer_amount: "1500000000000000000000000000",
    daily_limit: "1500000000000000000000000000",
    max_outstanding_amount: "5250000000000000000000000000",
    enabled: true,
    source_chain_id: "338",
  };
  const payloadHash = routeConfigPayloadHash(config);
  assert.equal(payloadHash, "0x745a068fb01e0a62e3ea417902ffe1ab52273306d7bee37095836f1c94576661");
  assert.equal(chainControlDigest({ xitcoinChainId: "xitcoin-testnet-pq-1", routeId: config.route_id, action: "update_route_config",
    payloadHash, nonce: "4", notBeforeUnix: "1765800000", expiresUnix: "1766059200" }),
  "0x5e7a9a80d3c2e24018b75251ceaf1de10bad39b10536d4818a7d0f6d8e7925ba");
});

test("the next route configuration only changes the signers", () => {
  const input = plan();
  const next = nextRouteConfig(validateRotationPlan(input));
  assert.deepEqual(Object.keys(next), ["route_id", "bridge_signers", "guardian", "max_transfer_amount", "daily_limit", "max_outstanding_amount", "enabled", "source_chain_id"]);
  assert.deepEqual(next.bridge_signers, input.newSigners);
  for (const field of ["route_id", "guardian", "max_transfer_amount", "daily_limit", "max_outstanding_amount", "enabled", "source_chain_id"]) {
    assert.equal(next[field], input.chain.routeConfig[field]);
  }
  assert.deepEqual(describeRotation(input).added, [getAddress(address(replacement))]);
  assert.deepEqual(describeRotation(input).removed, [getAddress(address(signerKeys[2]))]);
});

test("unsafe or foreign plans are refused", () => {
  const current = signerKeys.map(address);
  const refused = [
    plan({ newSigners: [...current] }),
    plan({ newSigners: [current[0], current[0], address(replacement)] }),
    plan({ newSigners: [current[0], current[1], localAddress(localKeys.guardian)] }),
    plan({ newSigners: [current[0], current[1], localAddress(localKeys.recovery)] }),
    plan({ newSigners: [current[0], current[1], "0x0000000000000000000000000000000000000000"] }),
    plan({ newSigners: [current[0], current[1], ` ${address(replacement)}`] }),
    plan({ routeId: `0x${"11".repeat(32)}` }),
    plan({ xitcoinChainId: "xitcoin-testnet-v2-1" }),
    plan({ cronosChainId: NETWORK.mode === "mainnet" ? 338 : 25 }),
    plan({ network: "devnet" }),
    { ...plan(), extra: true },
    plan({ chain: { ...plan().chain, routeConfig: { ...plan().chain.routeConfig, bridge_signers: [current[0], current[1], address(replacement)] } } }),
    plan({ chain: { ...plan().chain, expiresUnix: plan().chain.notBeforeUnix } }),
    plan({ chain: { ...plan().chain, nonce: "04" } }),
  ];
  for (const input of refused) assert.throws(() => validateRotationPlan(input), /rotation plan/);
});

test("approvals bind every field and need two distinct current signers", async () => {
  const input = plan();
  const first = await signRotation(input, digestSigner(signerKeys[0]));
  const second = await signRotation(input, digestSigner(signerKeys[1]));
  assert.equal(verifyRotationApprovals(input, [first, second]).approvals.length, 2);
  await assert.rejects(signRotation(input, digestSigner(replacement)), /not one of the current signers/);
  assert.throws(() => verifyRotationApprovals(input, [first]), /two or three/);
  assert.throws(() => verifyRotationApprovals(input, [first, first]), /duplicate/);
  assert.throws(() => verifyRotationApprovals(input, [first, { ...second, chainSignature: first.chainSignature }]), /chain approval/);
  assert.throws(() => verifyRotationApprovals(input, [first, { ...second, vaultSignature: first.vaultSignature }]), /vault approval/);
  // Any other field changes both digests.
  const tampered = [
    plan({ newSigners: [input.newSigners[0], input.newSigners[1], address(key(0x15))] }),
    plan({ chain: { ...input.chain, nonce: "5" } }),
    plan({ chain: { ...input.chain, routeConfig: { ...input.chain.routeConfig, enabled: false } } }),
    plan({ cronos: { ...input.cronos, deadline: "1765900001" } }),
    plan({ vault: "0x21c2B745302353DB64C7bbf5c67B13BdA5b1Da5c" }),
  ];
  for (const other of tampered) {
    assert.throws(() => verifyRotationApprovals(other, [first, second]), /approval of/);
  }
  const base = rotationDigests(input);
  assert.notEqual(base.chainDigest, base.vaultDigest);
});

test("an encrypted signer keystore approves without exposing its key", async () => {
  const directory = mkdtempSync(join(tmpdir(), "rotation-keystore-"));
  try {
    const wallet = new Wallet(signerKeys[0].privateKey);
    const keystorePath = join(directory, "keystore.json");
    const credentialPath = join(directory, "keystore-password");
    writeFileSync(keystorePath, encryptKeystoreJsonSync({ address: wallet.address, privateKey: wallet.privateKey }, "correct horse battery staple", { scrypt: { N: 1024 } }), { mode: 0o600 });
    writeFileSync(credentialPath, "correct horse battery staple\n", { mode: 0o600 });
    chmodSync(keystorePath, 0o600);
    const loaded = await createEncryptedKeystoreDigestSigner({ keystorePath, credentialPath, expectedAddress: wallet.address, expectedCredentialOwnerUid: process.geteuid() });
    const approval = await signRotation(plan(), loaded);
    assert.deepEqual(Object.keys(approval), ["signer", "chainSignature", "vaultSignature"]);
    assert.equal(JSON.stringify(approval).includes(wallet.privateKey.slice(2)), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function run(args, { input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input ?? "");
  });
}

async function startRouteRest(state) {
  const server = createServer((request, response) => {
    if (request.url !== `/xitcoin/bridge/v1/routes/${NETWORK.routeId}`) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ route: state.route, height: "100" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, stop: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}

const evm = evmAvailability();
test("prepare, sign, assemble, queue, execute and check against the reviewed vault", { skip: evm.skip, timeout: 240_000 }, async () => {
  const cleanup = [];
  const directory = mkdtempSync(join(tmpdir(), "rotation-flow-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  try {
    const chain = await startAnvil(evm.anvil, { chainId: NETWORK.cronosChainId });
    cleanup.push(chain.stop);
    const artifacts = { vault: compile(evm.forge, "vault-main").CronosBridgeVault, token: compile(evm.forge, "token").MockERC20 };
    const current = signerKeys.map(address);
    const bridge = await deployBridge(chain, artifacts, { routeId: NETWORK.routeId, signers: current, version: "main" });
    const proxies = [await startProxy(chain.url), await startProxy(chain.url)];
    for (const proxy of proxies) cleanup.push(proxy.stop);
    const state = {
      route: {
        route_id: NETWORK.routeId,
        source_chain_id: NETWORK.cronosChainIdText,
        bridge_signers: current.map((value) => value.toLowerCase()),
        guardian: localAddress(localKeys.guardian),
        max_transfer_amount: "25000000000000000000000",
        daily_limit: "100000000000000000000000",
        max_outstanding_amount: "42000000000000000000000000",
        enabled: true,
        paused: false,
        signer_set_version: "1",
        control_nonce: "3",
        outbound_nonce: "1",
      },
    };
    const rests = [await startRouteRest(state), await startRouteRest(state)];
    for (const rest of rests) cleanup.push(rest.stop);
    const origins = ["--xitcoin-rest", rests[0].url, "--xitcoin-rest", rests[1].url, "--cronos-rpc", proxies[0].url, "--cronos-rpc", proxies[1].url];
    const newSigners = [current[0], current[1], address(replacement)];

    const prepared = await run(["prepare", "--new", newSigners.join(","), "--vault", bridge.vault, ...origins]);
    assert.equal(prepared.code, 0, prepared.stderr);
    const planPath = join(directory, "plan.json");
    writeFileSync(planPath, prepared.stdout);
    const prepared_ = JSON.parse(prepared.stdout);
    assert.equal(prepared_.chain.nonce, "4");
    assert.equal(prepared_.cronos.nonce, "0");

    // The origins must agree.
    proxies[1].hook = async ({ message, forward }) => (message.method === "eth_call" && message.params[0].data.startsWith(new Interface(["function governanceNonce()"]).getFunction("governanceNonce").selector)
      ? JSON.stringify({ jsonrpc: "2.0", id: message.id, result: `0x${"0".repeat(63)}9` }) : forward());
    const disagreeing = await run(["prepare", "--new", newSigners.join(","), "--vault", bridge.vault, ...origins]);
    assert.notEqual(disagreeing.code, 0);
    assert.match(disagreeing.stderr, /disagree/);
    proxies[1].hook = null;

    const approvals = [];
    for (const signingKey of signerKeys.slice(0, 2)) {
      const path = join(directory, `approval-${approvals.length}.json`);
      writeFileSync(path, JSON.stringify(await signRotation(prepared_, digestSigner(signingKey))));
      approvals.push(path);
    }
    const assembled = await run(["assemble", planPath, ...approvals]);
    assert.equal(assembled.code, 0, assembled.stderr);
    const output = JSON.parse(assembled.stdout);
    assert.equal(output.cronos.to, getAddress(bridge.vault));
    assert.equal(output.xitcoin.args.slice(0, 4).join(" "), `tx bridge update-route ${NETWORK.routeId}`);
    assert.deepEqual(output.xitcoin.args.slice(4, 7), newSigners);

    const send = async (data) => {
      const raw = await signedCall(chain, localKeys.submitter, { to: bridge.vault, data, gasLimit: 500_000n });
      const hash = await chain.rpc("eth_sendRawTransaction", [raw]);
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const receipt = await chain.rpc("eth_getTransactionReceipt", [hash]);
        if (receipt) return receipt.status === "0x1";
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("transaction was not mined");
    };
    assert.equal(await send(output.cronos.queue), true);
    let checked = JSON.parse((await run(["check", planPath, ...origins])).stdout);
    assert.equal(checked.stage, "vault_queued_waiting");

    assert.equal(await send(output.cronos.execute), false, "the rotation must wait for its delay");
    await chain.rpc("evm_increaseTime", [MAIN_GOVERNANCE.limitIncreaseDelay + 1]);
    await chain.rpc("evm_mine", []);
    checked = JSON.parse((await run(["check", planPath, ...origins])).stdout);
    assert.equal(checked.stage, "vault_queued_ready");
    assert.equal(await send(output.cronos.execute), true);
    checked = JSON.parse((await run(["check", planPath, ...origins])).stdout);
    assert.equal(checked.stage, "vault_rotated_chain_pending");
    assert.equal(checked.vault.signerSetVersion, "2");
    assert.deepEqual(checked.vault.signers, newSigners.map((value) => getAddress(value)));

    // The same approvals cannot queue again.
    assert.equal(await send(output.cronos.queue), false);

    state.route = { ...state.route, bridge_signers: newSigners, signer_set_version: "2", control_nonce: "4" };
    checked = JSON.parse((await run(["check", planPath, ...origins])).stdout);
    assert.equal(checked.stage, "done");
  } finally {
    for (const step of cleanup.reverse()) await step();
  }
});
