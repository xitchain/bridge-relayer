import assert from "node:assert/strict";
import test from "node:test";

import { buildSignerRuntime, loadSignerConfig, validateSignerConfig, verifySignerRelease } from "../src/signer-bootstrap.js";
import { XITCOIN_TESTNET_ROUTE_ID } from "../src/protocol.js";

const CONFIG = Object.freeze({
  version: 1,
  releaseCommit: "a".repeat(40),
  identity: "signer-1",
  expectedAddress: "0xF54f893fc9b983589d3812a0F1F318d593763E55",
  keystorePath: "/var/lib/xitcoin-bridge/signer-1/keystore.json",
  journalPath: "/var/lib/xitcoin-bridge/signer-1-journal/approvals.sqlite",
  listen: { host: "127.0.0.1", port: 43101 },
  policy: {
    routeId: XITCOIN_TESTNET_ROUTE_ID,
    cronosRouteId: "0x1e886fc052308af260c6060c2064362760ece341f8ee0ca1f77d1b7f20dbc0e7",
    cronosChainId: 338,
    cronosVault: "0x1111111111111111111111111111111111111111",
    maximumAmount: "1000",
    maximumDeadlineSeconds: 300,
  },
  cronos: {
    rpcUrls: ["https://cronos-a.example.test", "https://cronos-b.example.test"],
    confirmations: 64,
  },
  xitcoin: {
    rpcUrls: ["https://xitcoin-a.example.test", "http://127.0.0.1:41657"],
    restUrls: ["https://xitcoin-a-rest.example.test", "http://127.0.0.1:41317"],
    chainId: "xitcoin-testnet-pq-1",
    safetyLag: 1,
    allowLoopbackHttp: true,
  },
});

test("accepts only a strict pinned testnet signer configuration", () => {
  const config = validateSignerConfig(CONFIG);
  assert.equal(config.identity, "signer-1");
  assert.equal(config.policy.cronosChainId, 338);
  assert.equal(config.policy.cronosRouteId, "0x1e886fc052308af260c6060c2064362760ece341f8ee0ca1f77d1b7f20dbc0e7");
  assert.equal(config.xitcoin.chainId, "xitcoin-testnet-pq-1");
  assert.throws(() => validateSignerConfig({ ...CONFIG, unexpected: true }), /unsupported/);
  // Pinned release, and at least two Cronos confirmations as the submitters.
  const { releaseCommit, ...unpinned } = CONFIG;
  assert.throws(() => validateSignerConfig(unpinned), /release commit is required/);
  assert.throws(() => validateSignerConfig({ ...CONFIG, releaseCommit: "A".repeat(40) }), /release commit is invalid/);
  assert.throws(() => validateSignerConfig({ ...CONFIG, cronos: { ...CONFIG.cronos, confirmations: 1 } }), /confirmations is invalid/);
  assert.equal(validateSignerConfig({ ...CONFIG, cronos: { ...CONFIG.cronos, confirmations: 2 } }).cronos.confirmations, 2);
  assert.throws(() => validateSignerConfig({ ...CONFIG, identity: "signer-4" }), /canonical/);
  assert.throws(() => validateSignerConfig({ ...CONFIG, policy: { ...CONFIG.policy, cronosChainId: 25 } }), /not the one of this network/);
  assert.throws(() => validateSignerConfig({ ...CONFIG, policy: { ...CONFIG.policy, routeId: "cronos-xitcoin-xtc-v1" } }), /not the route of this network/);
  assert.throws(() => validateSignerConfig({ ...CONFIG, policy: { ...CONFIG.policy, cronosRouteId: `0x${"66".repeat(32)}` } }), /not the route of this network/);
  assert.throws(() => validateSignerConfig({ ...CONFIG, xitcoin: { ...CONFIG.xitcoin, chainId: "wrong" } }), /not the one of this network/);
  const { journalPath: omitted, ...withoutJournal } = CONFIG;
  assert.equal(omitted, config.journalPath);
  assert.throws(() => validateSignerConfig(withoutJournal), /journal path is required/);
  assert.throws(() => validateSignerConfig({ ...CONFIG, journalPath: "approvals.sqlite" }), /journal path must be absolute/);
  // Every signer needs the destination reads that an explicit re-issue requires.
  const { restUrls, ...withoutRest } = CONFIG.xitcoin;
  assert.deepEqual(config.xitcoin.restUrls, restUrls);
  assert.throws(() => validateSignerConfig({ ...CONFIG, xitcoin: withoutRest }), /REST URLs are required/);
  assert.throws(() => validateSignerConfig({ ...CONFIG, xitcoin: { ...withoutRest, restUrls: [restUrls[0], restUrls[1], "https://c.example.test"] } }), /pair/);
});

test("loads only a root-owned non-writable regular config without following links", async () => {
  let flags;
  let closed = false;
  const config = await loadSignerConfig("/etc/xitcoin-bridge/signer-1.json", {
    open: async (_path, openFlags) => {
      flags = openFlags;
      return {
        async stat() { return { uid: 0, mode: 0o100644, size: 100, isFile: () => true }; },
        async readFile() { return JSON.stringify(CONFIG); },
        async close() { closed = true; },
      };
    },
  });
  assert.equal(config.identity, "signer-1");
  assert.ok(flags > 0);
  assert.equal(closed, true);
  await assert.rejects(() => loadSignerConfig("relative.json"), /could not be loaded/);
  await assert.rejects(() => loadSignerConfig("/etc/config.json", {
    open: async () => ({
      async stat() { return { uid: 1000, mode: 0o100644, size: 10, isFile: () => true }; },
      async readFile() { return JSON.stringify(CONFIG); },
      async close() {},
    }),
  }), /could not be loaded/);
});

test("composes both independent watchers and starts only after credentials load", async () => {
  const calls = [];
  const fakeServer = { close() {} };
  const runtime = await buildSignerRuntime(CONFIG, {
    credentialsDirectory: "/run/credentials/xitcoin-bridge-signer-1.service",
    connectCronos: async (options) => { calls.push(["cronos", options]); return ["c1", "c2"]; },
    connectXitcoin: (options) => { calls.push(["xitcoin", options]); return ["x1", "x2"]; },
    makeCronosWatcher: (options) => ({ kind: "cronos", ...options }),
    makeXitcoinWatcher: (options) => ({ kind: "xitcoin", ...options }),
    makeVerifier: (watchers) => { calls.push(["verifier", watchers]); return async () => ({ canonical: true, finalized: true }); },
    makeRetirementVerifier: (options) => { calls.push(["retirement", options]); return "verify-retirement"; },
    makeService: async (options) => { calls.push(["service", options]); return { approve: async () => ({}) }; },
    makeJournal: (path) => { calls.push(["journal", path]); return { plan() {}, record() {}, path }; },
    makeHandler: async (options) => { calls.push(["handler", options]); return async () => {}; },
    startServer: async (options) => { calls.push(["server", options]); return fakeServer; },
  });
  assert.equal(runtime.server, fakeServer);
  assert.equal(calls.find(([name]) => name === "cronos")[1].chainId, 338);
  assert.equal(calls.find(([name]) => name === "xitcoin")[1].allowHttp, true);
  assert.equal(calls.find(([name]) => name === "verifier")[1].cronosRouteId, CONFIG.policy.cronosRouteId);
  assert.equal(calls.find(([name]) => name === "service")[1].keystoreCredentialPath, "/run/credentials/xitcoin-bridge-signer-1.service/keystore-password");
  assert.equal(calls.find(([name]) => name === "handler")[1].transportCredentialPath, "/run/credentials/xitcoin-bridge-signer-1.service/transport-token");
  assert.deepEqual(calls.find(([name]) => name === "server")[1].host, "127.0.0.1");
  assert.equal(calls.find(([name]) => name === "verifier")[1].cronosWatcher.routeId, CONFIG.policy.cronosRouteId);
  assert.equal(calls.find(([name]) => name === "journal")[1], CONFIG.journalPath);
  assert.equal(calls.find(([name]) => name === "service")[1].journal.path, CONFIG.journalPath);
  assert.deepEqual([...calls.find(([name]) => name === "service")[1].policy.destinations], ["xitcoin-testnet-pq-1"]);
  assert.equal(calls.find(([name]) => name === "service")[1].verifyRetirement, "verify-retirement");
  const retirement = calls.find(([name]) => name === "retirement")[1];
  assert.deepEqual(retirement.xitcoinOrigins, [{ rpcUrl: CONFIG.xitcoin.rpcUrls[0], restUrl: CONFIG.xitcoin.restUrls[0] },
    { rpcUrl: CONFIG.xitcoin.rpcUrls[1], restUrl: CONFIG.xitcoin.restUrls[1] }]);
  assert.deepEqual([retirement.cronosRpcUrls, retirement.cronosVault, retirement.cronosChainId, retirement.cronosConfirmations],
    [CONFIG.cronos.rpcUrls, CONFIG.policy.cronosVault, 338, 64]);
});

test("the default destination retirement verifier is built on the bounded quorum transports", async () => {
  let service;
  await buildSignerRuntime(CONFIG, {
    credentialsDirectory: "/run/credentials/xitcoin-bridge-signer-1.service",
    connectCronos: async () => ["c1", "c2"], connectXitcoin: () => ["x1", "x2"],
    makeCronosWatcher: () => ({}), makeXitcoinWatcher: () => ({}), makeVerifier: () => async () => ({}),
    makeService: async (options) => { service = options; return {}; }, makeJournal: () => ({}),
    makeHandler: async () => async () => {}, startServer: async () => ({}),
  });
  assert.equal(typeof service.verifyRetirement, "function");
});

test("the signer runs only from its pinned, root-owned release", async () => {
  const pinned = `/opt/xitcoin-bridge-relayer/${"a".repeat(40)}/src/signer-cli.js`;
  const metadata = (overrides = {}) => ({ uid: 0, mode: 0o100644, isFile: () => true, isDirectory: () => true, ...overrides });
  const resolve = async (path) => path.replace("/current/", `/${"a".repeat(40)}/`);
  assert.equal(await verifySignerRelease(CONFIG, "/opt/xitcoin-bridge-relayer/current/src/signer-cli.js", { resolve, stat: async () => metadata() }), "a".repeat(40));
  await assert.rejects(verifySignerRelease(CONFIG, `/opt/xitcoin-bridge-relayer/${"b".repeat(40)}/src/signer-cli.js`, { resolve, stat: async () => metadata() }), /does not match/);
  await assert.rejects(verifySignerRelease(CONFIG, pinned.replace("signer-cli", "coordinator-cli"), { resolve, stat: async () => metadata() }), /does not match/);
  await assert.rejects(verifySignerRelease(CONFIG, pinned, { resolve, stat: async (path) => metadata(path === pinned ? { uid: 1001 } : {}) }), /does not match/);
  await assert.rejects(verifySignerRelease(CONFIG, pinned, { resolve, stat: async (path) => metadata(path === "/opt/xitcoin-bridge-relayer" ? { mode: 0o40775 } : {}) }), /does not match/);
  const source = await (await import("node:fs/promises")).readFile(new URL("../src/signer-cli.js", import.meta.url), "utf8");
  assert.match(source, /await verifySignerRelease\(config, fileURLToPath\(import\.meta\.url\)\);\n\s+const runtime = await buildSignerRuntime/);
});
