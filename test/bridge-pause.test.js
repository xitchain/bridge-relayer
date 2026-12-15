import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { SigningKey, Transaction, Wallet, computeAddress, encryptKeystoreJsonSync, getAddress } from "ethers";

import { describePause, guardianPauseDigest, resumePayloadHash, signAsGuardian, signAsSigner, validatePausePlan, verifyPauseApprovals } from "../src/bridge-pause.js";
import { NETWORK } from "../src/network-identity.js";
import { chainControlDigest } from "../src/signer-rotation.js";
import { MAIN_GOVERNANCE, compile, deployBridge, evmAvailability, localAddress, localKeys, signedCall, startAnvil, startProxy } from "./evm/harness.js";

const cli = fileURLToPath(new URL("../src/bridge-pause-cli.js", import.meta.url));
const key = (n) => new SigningKey(`0x${n.toString(16).padStart(64, "0")}`);
const signerKeys = [key(0x11), key(0x12), key(0x13)];
const address = (signingKey) => computeAddress(signingKey.publicKey);
const current = signerKeys.map(address);
const guardian = localAddress(localKeys.guardian);
const digestSigner = (signingKey) => ({
  signerAddress: address(signingKey),
  async signDigest(digest) { return signingKey.sign(digest).serialized; },
});
const base = {
  version: 1,
  network: NETWORK.mode,
  xitcoinChainId: NETWORK.xitcoinChainId,
  cronosChainId: NETWORK.cronosChainId,
  routeId: NETWORK.routeId,
  vault: "0x3C303F0dEe15E533B1f29CC51fc06d59Bd4EFd65",
};
const routeConfig = {
  route_id: NETWORK.routeId,
  bridge_signers: current,
  guardian,
  max_transfer_amount: "25000000000000000000000",
  daily_limit: "100000000000000000000000",
  max_outstanding_amount: "42000000000000000000000000",
  enabled: true,
  source_chain_id: NETWORK.cronosChainIdText,
};
const guardianCall = (call) => ({ by: "guardian", call, guardian, accountNonce: "7", gasPrice: "800000000000" });
const pausePlan = (overrides = {}) => ({ ...base, action: "pause", chain: { guardian, nonce: "1765800000", expiresUnix: "1765843200" }, cronos: guardianCall("pause"), ...overrides });
const resumePlan = (overrides = {}) => ({
  ...base,
  action: "resume",
  chain: { routeConfig, nonce: "5", notBeforeUnix: "1765800000", expiresUnix: "1766059200" },
  cronos: { by: "signers", signers: current, nonce: "1", signerSetVersion: "2", deadline: "1765900000" },
  ...overrides,
});

test("pause and resume digests match the pos-chain implementation", { skip: NETWORK.mode !== "testnet" }, () => {
  // Computed with pos-chain GuardianPauseDigest, RouteStatePayloadHash and ControlDigest (main 85a479c).
  const routeId = "0x1e886fc052308af260c6060c2064362760ece341f8ee0ca1f77d1b7f20dbc0e7";
  const xitcoinChainId = "xitcoin-testnet-pq-1";
  assert.equal(guardianPauseDigest({ xitcoinChainId, routeId, nonce: "1765800000", expiresUnix: "1765843200" }),
    "0x04d6cb80a45496527efa0796ae32d6d34cc80d7e33586e1ab0c91d8eaa648c4c");
  const payloadHash = resumePayloadHash({
    route_id: routeId,
    bridge_signers: ["0x6d1a4d2b90b3ea69d36c0231fe9d482ffeb1574e", "0x1a637ffcd288511005eacceb8cbbd180a8b23df2", "0x2B5AD5c4795c026514f8317c7a215E218DcCD6cF"],
    guardian: "0xcb1674f8edd69b823bfabd735217adddfc911499",
    max_transfer_amount: "1500000000000000000000000000",
    daily_limit: "1500000000000000000000000000",
    max_outstanding_amount: "5250000000000000000000000000",
    enabled: true,
    source_chain_id: "338",
  });
  assert.equal(payloadHash, "0x3b699b8d00efb65f973e45f351ddd3ec47cb57a17e6e4f98de3aaf1e5e3bf063");
  assert.equal(chainControlDigest({ xitcoinChainId, routeId, action: "resume_route", payloadHash, nonce: "5", notBeforeUnix: "1765800000", expiresUnix: "1766059200" }),
    "0x6ecd26cc052c93bd1161c0b81a2d910153d7ccc2199ef45b859e4e6a60e488ee");
});

test("unsafe or foreign plans are refused", () => {
  const pause = pausePlan();
  const resume = resumePlan();
  validatePausePlan(pause);
  validatePausePlan(resume);
  validatePausePlan(resumePlan({ cronos: guardianCall("unpause") }));
  const refused = [
    pausePlan({ action: "close" }),
    pausePlan({ chain: null, cronos: null }),
    pausePlan({ routeId: `0x${"11".repeat(32)}` }),
    pausePlan({ xitcoinChainId: "xitcoin-testnet-v2-1" }),
    pausePlan({ cronosChainId: NETWORK.mode === "mainnet" ? 338 : 25 }),
    pausePlan({ network: "devnet" }),
    { ...pause, extra: true },
    // A pause can never carry the reopening, nor the reverse.
    pausePlan({ cronos: guardianCall("unpause") }),
    resumePlan({ cronos: guardianCall("pause") }),
    pausePlan({ cronos: resume.cronos }),
    pausePlan({ chain: resume.chain }),
    resumePlan({ chain: pause.chain }),
    pausePlan({ cronos: { ...pause.cronos, gasPrice: "25000000000001" } }),
    pausePlan({ chain: { ...pause.chain, nonce: "0" } }),
    resumePlan({ chain: { ...resume.chain, expiresUnix: resume.chain.notBeforeUnix } }),
    resumePlan({ cronos: { ...resume.cronos, signers: [current[0], current[0], current[1]] } }),
  ];
  for (const input of refused) assert.throws(() => validatePausePlan(input), /pause plan/);
});

test("the guardian signs a pause and nothing else", async () => {
  const plan = pausePlan();
  const approval = await signAsGuardian(plan, digestSigner(localKeys.guardian));
  const transaction = Transaction.from(approval.vaultTransaction);
  assert.equal(transaction.from, guardian);
  assert.equal(transaction.to, base.vault);
  assert.equal(transaction.data, "0x8456cb59");
  assert.equal(transaction.value, 0n);
  assert.equal(transaction.chainId, BigInt(NETWORK.cronosChainId));
  assert.equal(describePause(plan).cronos.maximumFee, "96000000000000000");
  verifyPauseApprovals(plan, [approval]);
  await assert.rejects(signAsGuardian(plan, digestSigner(signerKeys[0])), /not the chain guardian/);
  await assert.rejects(signAsSigner(plan, digestSigner(signerKeys[0])), /nothing for the signers/);
  assert.throws(() => verifyPauseApprovals(plan, []), /one guardian approval/);
  for (const other of [pausePlan({ chain: { ...plan.chain, nonce: "1765800001" } }), pausePlan({ cronos: { ...plan.cronos, accountNonce: "8" } }), pausePlan({ chain: null })]) {
    assert.throws(() => verifyPauseApprovals(other, [approval]), /does not match the plan/);
  }
});

test("reopening needs two distinct current signers on every field", async () => {
  const plan = resumePlan();
  const first = await signAsSigner(plan, digestSigner(signerKeys[0]));
  const second = await signAsSigner(plan, digestSigner(signerKeys[1]));
  assert.equal(verifyPauseApprovals(plan, [first, second]).signerApprovals.length, 2);
  await assert.rejects(signAsSigner(plan, digestSigner(localKeys.guardian)), /not a current chain signer/);
  await assert.rejects(signAsGuardian(plan, digestSigner(localKeys.guardian)), /nothing for the guardian/);
  assert.throws(() => verifyPauseApprovals(plan, [first]), /two or three/);
  assert.throws(() => verifyPauseApprovals(plan, [first, first]), /duplicate/);
  assert.throws(() => verifyPauseApprovals(plan, [first, { ...second, vaultSignature: first.vaultSignature }]), /vault approval/);
  const tampered = [
    resumePlan({ chain: { ...plan.chain, nonce: "6" } }),
    resumePlan({ chain: { ...plan.chain, routeConfig: { ...routeConfig, enabled: false } } }),
    resumePlan({ cronos: { ...plan.cronos, deadline: "1765900001" } }),
    resumePlan({ vault: "0x21c2B745302353DB64C7bbf5c67B13BdA5b1Da5c" }),
  ];
  for (const other of tampered) assert.throws(() => verifyPauseApprovals(other, [first, second]), /does not match the plan/);

  // Chain by the signers, vault by the guardian: both are needed.
  const mixed = resumePlan({ cronos: guardianCall("unpause") });
  const approvals = [await signAsSigner(mixed, digestSigner(signerKeys[0])), await signAsSigner(mixed, digestSigner(signerKeys[2]))];
  assert.equal(approvals[0].vaultSignature, null);
  assert.throws(() => verifyPauseApprovals(mixed, approvals), /one guardian approval/);
  const unpause = await signAsGuardian(mixed, digestSigner(localKeys.guardian));
  assert.equal(unpause.chainSignature, null);
  assert.equal(Transaction.from(unpause.vaultTransaction).data, "0x3f4ba83a");
  verifyPauseApprovals(mixed, [...approvals, unpause]);
});

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function startRouteRest(state) {
  const server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ route: state.route, height: "100" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, stop: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}

const evm = evmAvailability();
test("pause, then reopen by the guardian and by the signers, against the reviewed vault", { skip: evm.skip, timeout: 240_000 }, async () => {
  const cleanup = [];
  const directory = mkdtempSync(join(tmpdir(), "pause-flow-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  try {
    const chain = await startAnvil(evm.anvil, { chainId: NETWORK.cronosChainId });
    cleanup.push(chain.stop);
    const artifacts = { vault: compile(evm.forge, "vault-main").CronosBridgeVault, token: compile(evm.forge, "token").MockERC20 };
    const bridge = await deployBridge(chain, artifacts, { routeId: NETWORK.routeId, signers: current, version: "main" });
    const proxies = [await startProxy(chain.url), await startProxy(chain.url)];
    for (const proxy of proxies) cleanup.push(proxy.stop);
    const state = { route: { ...routeConfig, paused: false, signer_set_version: "1", control_nonce: "4", outbound_nonce: "1" } };
    const rests = [await startRouteRest(state), await startRouteRest(state)];
    for (const rest of rests) cleanup.push(rest.stop);
    const cronosOrigins = ["--vault", bridge.vault, "--cronos-rpc", proxies[0].url, "--cronos-rpc", proxies[1].url];
    const live = [...cronosOrigins, "--xitcoin-rest", rests[0].url, "--xitcoin-rest", rests[1].url];

    const guardianWallet = new Wallet(localKeys.guardian.privateKey);
    const keystorePath = join(directory, "keystore.json");
    const passwordPath = join(directory, "keystore-password");
    writeFileSync(keystorePath, encryptKeystoreJsonSync({ address: guardianWallet.address, privateKey: guardianWallet.privateKey }, "correct horse battery staple", { scrypt: { N: 1024 } }), { mode: 0o600 });
    writeFileSync(passwordPath, "correct horse battery staple\n", { mode: 0o600 });

    let count = 0;
    const file = (body) => { const path = join(directory, `file-${count += 1}.json`); writeFileSync(path, body); return path; };
    const ok = async (args) => { const result = await run(args); assert.equal(result.code, 0, result.stderr); return result; };
    const status = async () => JSON.parse((await ok(["status", ...live])).stdout);
    const mined = async (raw) => {
      const hash = await chain.rpc("eth_sendRawTransaction", [raw]);
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const receipt = await chain.rpc("eth_getTransactionReceipt", [hash]);
        if (receipt) return receipt.status === "0x1";
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("transaction was not mined");
    };
    const send = async (data) => mined(await signedCall(chain, localKeys.submitter, { to: bridge.vault, data, gasLimit: 500_000n }));
    const pause = async (args) => {
      const plan = file((await ok(["prepare-pause", ...args])).stdout);
      const signed = await ok(["sign-guardian", plan, keystorePath, passwordPath]);
      assert.equal((signed.stdout + signed.stderr).includes(guardianWallet.privateKey.slice(2)), false);
      return JSON.parse((await ok(["assemble", plan, file(signed.stdout)])).stdout);
    };
    const signerApprovals = async (plan) => {
      const paths = [];
      for (const signingKey of signerKeys.slice(1)) paths.push(file(JSON.stringify(await signAsSigner(JSON.parse(plan), digestSigner(signingKey)))));
      return paths;
    };

    assert.equal((await status()).bridge, "open");
    assert.match((await run(["prepare-resume", "--vault-by", "guardian", ...live])).stderr, /not paused/);

    const paused = await pause(live);
    assert.deepEqual(paused.xitcoin.args.slice(0, 4), ["tx", "bridge", "pause-route", NETWORK.routeId]);
    assert.equal(await mined(paused.cronos.rawTransaction), true);
    assert.equal((await status()).bridge, "partly_closed");
    state.route = { ...state.route, paused: true };
    const closed = await status();
    assert.equal(closed.bridge, "closed");
    assert.equal(closed.cronos.pausedByGuardian, true);
    assert.match((await run(["prepare-pause", ...live])).stderr, /already paused/);

    // Reopened by the guardian (vault, at once) and two signers (chain).
    let plan = (await ok(["prepare-resume", "--vault-by", "guardian", ...live])).stdout;
    assert.equal(JSON.parse(plan).chain.nonce, "5");
    let planPath = file(plan);
    const unpause = file((await ok(["sign-guardian", planPath, keystorePath, passwordPath])).stdout);
    let output = JSON.parse((await ok(["assemble", planPath, ...await signerApprovals(plan), unpause])).stdout);
    assert.deepEqual(output.xitcoin.args.slice(0, 5), ["tx", "bridge", "resume-route", NETWORK.routeId, "5"]);
    assert.equal(await mined(output.cronos.rawTransaction), true);
    state.route = { ...state.route, paused: false, control_nonce: "5" };
    assert.equal((await status()).bridge, "open");

    // The vault can be paused alone, without any Xitcoin origin.
    const alone = await pause(["--side", "cronos", ...cronosOrigins]);
    assert.equal(alone.xitcoin, null);
    assert.equal(await mined(alone.cronos.rawTransaction), true);
    assert.equal((await status()).bridge, "partly_closed");

    // Reopened by two signers: queued, then executed after the delay.
    plan = (await ok(["prepare-resume", "--vault-by", "signers", ...live])).stdout;
    assert.equal(JSON.parse(plan).chain, null);
    planPath = file(plan);
    output = JSON.parse((await ok(["assemble", planPath, ...await signerApprovals(plan)])).stdout);
    assert.equal(output.cronos.to, getAddress(bridge.vault));
    assert.equal(await send(output.cronos.queue), true);
    assert.equal((await status()).cronos.queuedResume.state, "waiting");
    assert.match((await run(["prepare-resume", "--vault-by", "signers", ...live])).stderr, /already queued/);
    assert.equal(await send(output.cronos.execute), false, "the resume must wait for its delay");
    await chain.rpc("evm_increaseTime", [MAIN_GOVERNANCE.limitIncreaseDelay + 1]);
    await chain.rpc("evm_mine", []);
    assert.equal((await status()).cronos.queuedResume.state, "ready");
    assert.equal(await send(output.cronos.execute), true);
    assert.equal((await status()).bridge, "open");
    assert.equal(await send(output.cronos.queue), false, "the same approvals cannot queue again");
  } finally {
    for (const step of cleanup.reverse()) await step();
  }
});
