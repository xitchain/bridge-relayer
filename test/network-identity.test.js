// One process serves one network (src/network-identity.js). The mainnet checks
// run in a child process, because the network is selected once at start.
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { NETWORK, NETWORKS, selectNetwork } from "../src/network-identity.js";
import { TESTNET_ROUTE_ID, TESTNET_ROUTE_LABEL } from "../src/preflight.js";
import { XITCOIN_TESTNET_ROUTE_ID } from "../src/protocol.js";
import { XITCOIN_MAINNET_CHAIN_ID, XITCOIN_TESTNET_CHAIN_ID } from "../src/xitcoin-transaction.js";
import { CRONOS_MAINNET_CHAIN_ID, CRONOS_TESTNET_CHAIN_ID } from "../src/cronos-rpc.js";

const SRC = new URL("../src/", import.meta.url);

test("testnet is the default, mainnet is explicit and any other value stops", () => {
  assert.equal(selectNetwork(undefined), NETWORKS.testnet);
  assert.equal(selectNetwork("testnet"), NETWORKS.testnet);
  assert.equal(selectNetwork("mainnet"), NETWORKS.mainnet);
  for (const bad of ["", "Mainnet", " mainnet", "main", "constructor", "__proto__", null, 25]) assert.throws(() => selectNetwork(bad));
});

test("both identities are pinned and share nothing", () => {
  const { testnet, mainnet } = NETWORKS;
  assert.equal(testnet.routeLabel, TESTNET_ROUTE_LABEL);
  assert.equal(testnet.routeId, TESTNET_ROUTE_ID);
  assert.equal(testnet.routeId, XITCOIN_TESTNET_ROUTE_ID);
  assert.equal(testnet.xitcoinChainId, XITCOIN_TESTNET_CHAIN_ID);
  assert.equal(testnet.cronosChainIdBig, CRONOS_TESTNET_CHAIN_ID);
  assert.equal(mainnet.xitcoinChainId, XITCOIN_MAINNET_CHAIN_ID);
  assert.equal(mainnet.cronosChainIdBig, CRONOS_MAINNET_CHAIN_ID);
  assert.equal(mainnet.routeId, "0x06ea306c4bcbb00ceb2c987f7cc99800b5eef7b11990107f0a877f84811ff890");
  for (const key of Object.keys(testnet)) assert.notEqual(testnet[key], mainnet[key], key);
  assert.deepEqual(testnet.signerPorts, [43_101, 43_102, 43_103]);
  assert.deepEqual(mainnet.signerPorts, [44_101, 44_102, 44_103]);
  assert.equal(testnet.submitterUser, "xitcoin-bridge-submitter-");
  assert.equal(mainnet.submitterUser, "xitchain-relais-");
});

test("no source file carries its own network identity", () => {
  const pinned = new Set(["network-identity.js", "protocol.js", "preflight.js", "preflight-cli.js", "canary.js", "vectors.js"]);
  const declaration = /^export const (XITCOIN|CRONOS)_(TESTNET|MAINNET)_CHAIN_ID = /;
  for (const name of readdirSync(SRC)) {
    if (!name.endsWith(".js") || pinned.has(name)) continue;
    for (const line of readFileSync(new URL(name, SRC), "utf8").split("\n")) {
      if (/^\s*\/\//.test(line) || declaration.test(line)) continue;
      assert.doesNotMatch(line, /\b338n?\b|xitcoin-testnet-|TESTNET_ROUTE_ID|_TESTNET_CHAIN_ID|["']testnet["']/, `${name}: ${line.trim()}`);
    }
  }
});

function child(network, script) {
  const env = { ...process.env };
  delete env.XITCOIN_BRIDGE_NETWORK;
  delete env.NODE_TEST_CONTEXT;
  if (network !== undefined) env.XITCOIN_BRIDGE_NETWORK = network;
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], { env, encoding: "utf8", cwd: fileURLToPath(SRC), timeout: 60_000 });
}

// Every manifest of one network is refused by a process of the other one.
const SCRIPT = `
import assert from "node:assert/strict";
import { NETWORK, NETWORKS } from "./network-identity.js";
import { parseSubmitterManifest } from "./submitter-manifest.js";
import { CronosRpcQuorum } from "./cronos-rpc.js";
import { buildXitcoinSignDoc, encodeSubmitAttestation, XITCOIN_CHAIN_SCHEMA_COMMIT } from "./xitcoin-transaction.js";
import { createCredentialedSignerClients } from "./coordinator-transport.js";
import { SigningKey, computeAddress } from "ethers";
import { evmAddressToBech32 } from "./address.js";
const other = NETWORK === NETWORKS.mainnet ? NETWORKS.testnet : NETWORKS.mainnet;
const address = (n) => computeAddress(new SigningKey("0x" + n.toString(16).padStart(64, "0")).publicKey);
const signers = [address(1), address(2), address(3)];
const base = (n, destination) => ({ version: 1, mode: n.mode, destination, releaseCommit: "a".repeat(40), routeId: n.routeId,
  cronosChainId: n.cronosChainId, xitcoinChainId: n.xitcoinChainId, relayStorePath: "/a/r", ledgerPath: "/a/l", keystorePath: "/a/k", cycleIntervalMs: 5000 });
const rpcUrls = ["https://one.example", "https://two.example"];
const cronos = (n) => ({ ...base(n, "cronos"), cronos: { rpcUrls, allowLoopbackHttp: false, vault: address(9), vaultCodeHash: "0x" + "12".repeat(32),
  cronosRouteId: n.routeId, signerSetVersion: "1", authorizedSigners: signers, submitter: address(8), confirmations: 12, maxAmount: "1000",
  gasLimit: "300000", maxGasPrice: "1000", maxFee: "300000000", minDeadlineMarginSeconds: 60, maxBroadcastAttempts: 5,
  releaseLookbackBlocks: 5000, logRangeBlocks: 2000 }, xitcoin: { rpcUrls, allowLoopbackHttp: false, safetyLag: 2 } });
const xitcoin = (n) => ({ ...base(n, "xitcoin"), xitcoin: { origins: rpcUrls.map((rpcUrl, i) => ({ rpcUrl, restUrl: "https://rest" + i + ".example" })),
  allowLoopbackHttp: false, chainSchemaCommit: XITCOIN_CHAIN_SCHEMA_COMMIT, signerSetVersion: "1", authorizedSigners: signers,
  submitter: evmAddressToBech32(address(8)), confirmations: 2, historyBlocks: 1000, maxAmount: "1000", maxGas: "600000", gasAdjustmentPercent: 130,
  gasHeadroom: 30000, feeMultiplierPercent: 200, maxGasPrice: "100000000000", maxFee: "60000000000000000", minDeadlineMarginSeconds: 30,
  maxResendIntervalSeconds: 600, stalledAlertSeconds: 3600 }, cronos: { rpcUrls, allowLoopbackHttp: false, vault: address(9), cronosRouteId: n.routeId, confirmations: 3 } });
for (const make of [cronos, xitcoin]) {
  assert.equal(parseSubmitterManifest(make(NETWORK)).mode, NETWORK.mode);
  assert.throws(() => parseSubmitterManifest(make(other)));
  for (const key of ["mode", "routeId", "cronosChainId", "xitcoinChainId"]) {
    assert.throws(() => parseSubmitterManifest({ ...make(NETWORK), [key]: other[key] }), undefined, key);
  }
}
const quorum = (id) => new CronosRpcQuorum({ urls: rpcUrls, fetchImpl: async (_, request) => new Response(JSON.stringify({ jsonrpc: "2.0",
  id: JSON.parse(request.body).id, result: "0x" + id.toString(16) }), { headers: { "content-type": "application/json" } }) });
assert.equal(await quorum(NETWORK.cronosChainId).chainId(), NETWORK.cronosChainIdBig);
await assert.rejects(quorum(other.cronosChainId).chainId(), /unexpected Cronos chain/);
const key = new SigningKey("0x" + "8".padStart(64, "0"));
const doc = (chainId) => buildXitcoinSignDoc({ messageBytes: encodeSubmitAttestation({ submitter: evmAddressToBech32(address(8)), routeId: NETWORK.routeId,
  direction: "cronos_to_xitcoin", sourceChainId: NETWORK.cronosChainIdText, sourceRef: "0x" + "ab".repeat(32), nonce: "1",
  destination: evmAddressToBech32(address(7)), amount: "5", deadlineUnix: "2000000000", signatures: ["0x" + "11".repeat(65), "0x" + "22".repeat(65)] }),
  publicKey: key.compressedPublicKey, accountNumber: "1", sequence: "1", gasLimit: "400000", feeAmount: "1000", chainId });
doc(NETWORK.xitcoinChainId);
assert.throws(() => doc(other.xitcoinChainId));
const transports = (n) => createCredentialedSignerClients({ signers: n.signerPorts.map((port, i) => ({ identity: "signer-" + (i + 1),
  url: "http://127.0.0.1:" + port + "/v1/approve" })), credentialsDirectory: "/c", loadHeader: async () => async () => "", clientFactory: (value) => value });
assert.equal((await transports(NETWORK)).length, 3);
await assert.rejects(transports(other), /port is invalid/);
console.log("ok " + NETWORK.mode);
`;

test("a mainnet process accepts only the mainnet, a testnet process only the testnet", () => {
  for (const [variable, mode] of [[undefined, "testnet"], ["testnet", "testnet"], ["mainnet", "mainnet"]]) {
    const result = child(variable, SCRIPT);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), `ok ${mode}`);
  }
  const unknown = child("production", "import './network-identity.js';");
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /must be testnet or mainnet/);
});

test("this test process serves the network of its environment", () => {
  assert.equal(NETWORK, selectNetwork(process.env.XITCOIN_BRIDGE_NETWORK));
});
