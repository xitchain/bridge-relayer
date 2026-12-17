import assert from "node:assert/strict";
import test from "node:test";
import { TESTNET_ROUTE_ID } from "../src/preflight.js";
import { buildApprovalOnlyCoordinator, validateCoordinatorConfig, verifyCoordinatorRelease } from "../src/coordinator-bootstrap.js";
import { XITCOIN_TESTNET_ROUTE_ID } from "../src/protocol.js";

const addresses = ["0x1111111111111111111111111111111111111111", "0x2222222222222222222222222222222222222222", "0x3333333333333333333333333333333333333333"];
function manifest(overrides = {}) { return { version: 1, mode: "approval_only", releaseCommit: "a".repeat(40), statePath: "/var/lib/xitcoin-bridge/coordinator/relay.sqlite", cycleIntervalMs: 5000, approvalWindowSeconds: 300, maximumApprovals: 10, startHeights: { cronos: 1, xitcoin: 1 }, policy: { routeId: XITCOIN_TESTNET_ROUTE_ID, cronosRouteId: TESTNET_ROUTE_ID, cronosChainId: 338, cronosVault: "0x4444444444444444444444444444444444444444", signerSetVersion: 1, maximumAmount: "1000000000000000000000" }, authorizedSigners: addresses, signers: [1,2,3].map((index) => ({ identity: `signer-${index}`, url: `http://127.0.0.1:${43100 + index}/v1/approve` })), cronos: { rpcUrls: ["https://one.example", "https://two.example"], confirmations: 64, maxBatch: 100 }, xitcoin: { rpcUrls: ["http://127.0.0.1:41657", "https://rpc.example"], restUrls: ["http://127.0.0.1:41317", "https://rest.example"], chainId: "xitcoin-testnet-pq-1", safetyLag: 1, maxBatch: 100, allowLoopbackHttp: true }, ...overrides }; }

test("accepts only a pinned approval-only coordinator manifest", () => {
  const config = validateCoordinatorConfig(manifest());
  assert.equal(config.mode, "approval_only");
  assert.equal(config.policy.cronosChainId, 338);
  assert.throws(() => validateCoordinatorConfig(manifest({ mode: "submit" })), /approval-only/);
  assert.throws(() => validateCoordinatorConfig(manifest({ maximumApprovals: 101 })), /maximum approvals/);
  assert.throws(() => validateCoordinatorConfig(manifest({ policy: { ...manifest().policy, cronosRouteId: `0x${"11".repeat(32)}` } })), /route/);
  // The signers' amount ceiling is required: the coordinator applies their policy first.
  assert.equal(config.policy.maximumAmount, "1000000000000000000000");
  const { maximumAmount, ...withoutCeiling } = manifest().policy;
  assert.throws(() => validateCoordinatorConfig(manifest({ policy: withoutCeiling })), /maximum amount is required/);
  for (const bad of ["0", "01", "1e18", "-1"]) {
    assert.throws(() => validateCoordinatorConfig(manifest({ policy: { ...manifest().policy, maximumAmount: bad } })), /maximum amount is invalid/);
  }
  // The destination reads an approval re-issue needs: one REST API per RPC origin.
  const { restUrls, ...withoutRest } = manifest().xitcoin;
  assert.deepEqual(config.xitcoin.restUrls, restUrls);
  assert.throws(() => validateCoordinatorConfig(manifest({ xitcoin: withoutRest })), /REST APIs require two/);
  assert.throws(() => validateCoordinatorConfig(manifest({ xitcoin: { ...withoutRest, restUrls: [...restUrls, "https://third.example"] } })), /pair/);
});

test("binds the coordinator to its pinned, root-owned release like the submitter", async () => {
  const pinned = `/opt/xitcoin-bridge-relayer/${"a".repeat(40)}/src/coordinator-cli.js`;
  const metadata = (overrides = {}) => ({ uid: 0, mode: 0o100644, isFile: () => true, isDirectory: () => true, ...overrides });
  const trusted = { resolve: async (path) => path.replace("/current/", `/${"a".repeat(40)}/`), stat: async () => metadata() };
  assert.equal(await verifyCoordinatorRelease(manifest(), pinned, trusted), "a".repeat(40));
  // `current` is resolved to the pinned directory.
  assert.equal(await verifyCoordinatorRelease(manifest(), "/opt/xitcoin-bridge-relayer/current/src/coordinator-cli.js", trusted), "a".repeat(40));
  await assert.rejects(verifyCoordinatorRelease(manifest(), `/opt/xitcoin-bridge-relayer/${"b".repeat(40)}/src/coordinator-cli.js`, trusted), /does not match/);
  await assert.rejects(verifyCoordinatorRelease(manifest(), `/tmp/${"a".repeat(40)}/src/coordinator-cli.js`, trusted), /does not match/);
  for (const [path, bad] of [[pinned, metadata({ uid: 1000 })], [pinned, metadata({ mode: 0o100664 })], ["/opt", metadata({ mode: 0o40777 })],
    [pinned, metadata({ isFile: () => false })]]) {
    await assert.rejects(verifyCoordinatorRelease(manifest(), pinned, { resolve: async (x) => x,
      stat: async (target) => (target === path ? bad : metadata()) }), /does not match/, `${path}`);
  }
});

test("composes watchers, authenticated signers and an approval-only cycle", async () => {
  const calls = [];
  const store = { close() { calls.push("close"); } };
  const runtime = await buildApprovalOnlyCoordinator(manifest(), { credentialsDirectory: "/run/credentials/coordinator",
    connectCronos: async () => ["provider-1", "provider-2"], connectXitcoin: async () => ["client-1", "client-2"],
    makeSignerClients: async (options) => { calls.push(["signers", options.credentialsDirectory]); return [1, 2, 3].map(() => ({ async policy() { return { maximumAmount: "1000000000000000000000", maximumDeadlineSeconds: 900 }; } })); },
    makeCronosWatcher: (options) => ({ type: "cronos", options }), makeXitcoinWatcher: (options) => ({ type: "xitcoin", options }),
    makeStore: (path) => { calls.push(["store", path]); return store; },
    runCycle: async (options) => { calls.push(["cycle", options.clients.length, options.verifyRetired, options.maximumAmount]); assert.deepEqual(options.maxBatches, { cronos: 100, xitcoin: 100 }); return { mode: "approval_only", approved: 0, submissions: 0 }; },
    makeRetirementVerifier: (options) => { calls.push(["retirement", options]); return "verify-retired"; },
  });
  const report = await runtime.runOnce();
  assert.deepEqual(report, { mode: "approval_only", approved: 0, submissions: 0 });
  assert.ok(calls.some((item) => item[0] === "signers" && item[1] === "/run/credentials/coordinator"));
  assert.ok(calls.some((item) => item[0] === "cycle" && item[1] === 3 && item[2] === "verify-retired" && item[3] === "1000000000000000000000"));
  const retirement = calls.find((item) => item[0] === "retirement")[1];
  assert.deepEqual(retirement.xitcoinOrigins, [{ rpcUrl: "http://127.0.0.1:41657", restUrl: "http://127.0.0.1:41317" },
    { rpcUrl: "https://rpc.example", restUrl: "https://rest.example" }]);
  assert.deepEqual([retirement.cronosRpcUrls, retirement.cronosVault, retirement.cronosConfirmations, retirement.allowLoopbackHttp],
    [["https://one.example", "https://two.example"], "0x4444444444444444444444444444444444444444", 64, true]);
  // The default verifier is built on the bounded quorum transports.
  const real = await buildApprovalOnlyCoordinator(manifest(), { credentialsDirectory: "/run/credentials/coordinator",
    connectCronos: async () => [], connectXitcoin: async () => [],
    makeSignerClients: async () => [1, 2].map(() => ({ async policy() { return { maximumAmount: "1000000000000000000000", maximumDeadlineSeconds: 300 }; } })),
    makeCronosWatcher: () => ({}), makeXitcoinWatcher: () => ({}), makeStore: () => ({ close() {} }),
    runCycle: async (options) => typeof options.verifyRetired });
  assert.equal(await real.runOnce(), "function");
  runtime.close();
  assert.equal(calls.at(-1), "close");
});

test("the coordinator logs refused transfers as critical alerts and stops with a stable reason only", async () => {
  const { logCycleReport, stopReason } = await import("../src/coordinator-cli.js");
  const { FinalityViolation } = await import("../src/watchers.js");
  const out = [], err = [];
  logCycleReport({ mode: "approval_only", approved: 1, inBackoff: 1,
    refused: [{ sourceChain: "xitcoin", sourceRef: `0x${"44".repeat(32)}`, code: "recipient_not_allowed" }],
    deferred: [{ sourceChain: "cronos", sourceRef: "99".repeat(32), code: "approval_quorum_not_reached", attempts: 2, retryAt: 45,
      refusals: ["signer_unavailable", "source_unverified"] }] },
  { stdout: { write: (line) => out.push(JSON.parse(line)) }, stderr: { write: (line) => err.push(JSON.parse(line)) } });
  assert.deepEqual(err, [{ alert: "transfer_refused", severity: "critical", sourceChain: "xitcoin", sourceRef: `0x${"44".repeat(32)}`, code: "recipient_not_allowed" }]);
  assert.deepEqual([out[0].approved, out[0].refused, out[0].deferred, out[0].deferrals[0].refusals], [1, 1, 1, ["signer_unavailable", "source_unverified"]]);
  assert.equal(stopReason(new FinalityViolation("Cronos block 7 unavailable")), "finality_violation");
  assert.equal(stopReason(Object.assign(new Error("x"), { code: "rpc_disagreement" })), "rpc_disagreement");
  assert.equal(stopReason(new Error("https://secret.example/key=1 returned <html>")), "unexpected_error");
  assert.equal(stopReason(Object.assign(new Error("x"), { code: "Has Spaces https://x" })), "unexpected_error");
  assert.equal(stopReason(null), "unexpected_error");
});

// Review regression: the coordinator's ceiling was configured apart from the
// signers' one; a difference refused or approved the wrong amounts silently.
test("the coordinator refuses to start unless the signers apply its amount ceiling", async () => {
  const { createServer } = await import("node:http");
  const { verifySignerPolicies } = await import("../src/coordinator-bootstrap.js");
  const { RemoteSignerClient } = await import("../src/approvals.js");
  const { createSignerHttpHandler, createSignerPolicy } = await import("../src/signer-service.js");
  const token = `Bearer ${"t".repeat(40)}`;
  const servers = [];
  const clientFor = async (maximumAmount, maximumDeadlineSeconds = 900) => {
    const policy = createSignerPolicy({ routeIds: [XITCOIN_TESTNET_ROUTE_ID], cronosChainIds: [338], xitcoinChainIds: ["xitcoin-testnet-pq-1"],
      cronosVaults: ["0x4444444444444444444444444444444444444444"], maximumAmount, maximumDeadlineSeconds });
    const handler = createSignerHttpHandler({ service: { policy, async approve() { throw new Error("unused"); } },
      authorize: async (request) => request.headers.authorization === token, log: () => {} });
    const server = createServer(handler);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    return new RemoteSignerClient({ url: `http://127.0.0.1:${server.address().port}/v1/approve`, allowHttp: true, authorizationHeader: async () => token });
  };
  try {
    const ceiling = "1000";
    const same = [await clientFor(ceiling), await clientFor(ceiling), await clientFor(ceiling)];
    assert.deepEqual(await same[0].policy(), { maximumAmount: "1000", maximumDeadlineSeconds: 900 });
    assert.equal(await verifySignerPolicies({ clients: same, maximumAmount: ceiling, approvalWindowSeconds: 300 }), 3);
    await assert.rejects(verifySignerPolicies({ clients: [...same.slice(0, 2), await clientFor("999")], maximumAmount: ceiling, approvalWindowSeconds: 300 }),
      (error) => error.code === "signer_maximum_amount_mismatch");
    await assert.rejects(verifySignerPolicies({ clients: [...same.slice(0, 2), await clientFor(ceiling, 60)], maximumAmount: ceiling, approvalWindowSeconds: 300 }),
      (error) => error.code === "signer_deadline_window_too_short");
    // One signer down: two matching answers are enough; one alone is not.
    const down = { async policy() { throw new Error("down"); } };
    assert.equal(await verifySignerPolicies({ clients: [same[0], same[1], down], maximumAmount: ceiling, approvalWindowSeconds: 300 }), 2);
    await assert.rejects(verifySignerPolicies({ clients: [same[0], down, down], maximumAmount: ceiling, approvalWindowSeconds: 300 }),
      (error) => error.code === "signer_policy_unavailable");
    // Without the transport token the policy is refused like an approval.
    const anonymous = new RemoteSignerClient({ url: same[0].url.href, allowHttp: true, authorizationHeader: async () => `Bearer ${"x".repeat(40)}` });
    await assert.rejects(anonymous.policy());
  } finally { for (const server of servers) server.close(); }
});

test("an unreachable origin costs a cycle, a lasting outage or any other failure stops the coordinator", async () => {
  const { runCycles, MAXIMUM_TRANSPORT_FAILURES } = await import("../src/coordinator-cli.js");
  const { TransportError } = await import("../src/bounded-transport.js");
  const { FinalityViolation } = await import("../src/watchers.js");
  const play = async (steps) => {
    const logs = [], reports = []; let calls = 0, waits = 0;
    const runtime = { async runOnce() { const step = steps[calls++]; if (step instanceof Error) throw step; return step; } };
    const run = runCycles({ runtime, cycleIntervalMs: 15_000, stopping: () => calls >= steps.length,
      wait: async (ms) => { assert.equal(ms, 15_000); waits += 1; }, report: (value) => reports.push(value), log: (value) => logs.push(value) });
    const error = await run.then(() => undefined, (failure) => failure);
    return { error, calls, waits, logs, reports };
  };
  const slow = () => new TransportError("timeout");

  const passing = await play([slow(), new TransportError("http_status", undefined, 502), "ok"]);
  assert.equal(passing.error, undefined);
  assert.deepEqual(passing.logs, [{ event: "cycle_retried", reason: "timeout", failures: 1 }, { event: "cycle_retried", reason: "http_status", failures: 2 }]);
  assert.deepEqual([passing.reports, passing.waits], [["ok"], 2]);

  // A good cycle clears the count; the limit is on failures in a row.
  const almost = Array.from({ length: MAXIMUM_TRANSPORT_FAILURES - 1 }, slow);
  assert.equal((await play([...almost, "ok", ...almost, "ok"])).error, undefined);
  const lasting = await play([...almost, slow(), "never reached"]);
  assert.deepEqual([lasting.error.code, lasting.calls], ["timeout", MAXIMUM_TRANSPORT_FAILURES]);

  for (const failure of [new FinalityViolation("hash changed"), new Error("RPC disagreement")]) {
    const stopped = await play([failure, "never reached"]);
    assert.deepEqual([stopped.error, stopped.calls, stopped.logs.length], [failure, 1, 0]);
  }
});
