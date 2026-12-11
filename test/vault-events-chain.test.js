import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Interface, ZeroHash } from "ethers";

import { CronosRpcQuorum } from "../src/cronos-rpc.js";
import { TESTNET_ROUTE_ID } from "../src/preflight.js";
import { createVaultEventWatcher } from "../src/vault-events.js";
import { keys, signers } from "./fixtures/destination.js";
import { MAIN_GOVERNANCE, compile, controlSignatures, deployBridge, evmAvailability, localKeys, signedCall, startAnvil, startProxy }
  from "./evm/harness.js";

const evm = evmAvailability();
const options = { skip: evm.skip, timeout: 240_000 };
const VAULT = new Interface(["function pause()", "function unpause()", "function resume(uint256 nonce,uint256 deadline,bytes[] signatures)",
  "function executeResume(uint256 queuedNonce)", "function cancelResume()"]);
const CONFIRMATIONS = 2;

async function included(chain, raw) {
  const hash = await chain.rpc("eth_sendRawTransaction", [raw]);
  for (let i = 0; i < 100 && !(await chain.rpc("eth_getTransactionReceipt", [hash])); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  return hash;
}

// Every Runbook event of the main vault reaches the reconciler's watcher once,
// with its severity, at the finalized height.
test("main vault: pause, queued resume, guardian cancel, unpause and executed resume are each reported once", options, async () => {
  const directory = mkdtempSync(join(tmpdir(), "vault-events-"));
  const chain = await startAnvil(evm.anvil);
  const proxies = [await startProxy(chain.url), await startProxy(chain.url)];
  try {
    const artifacts = { vault: compile(evm.forge, "vault-main").CronosBridgeVault, token: compile(evm.forge, "token").MockERC20 };
    const bridge = await deployBridge(chain, artifacts, { routeId: TESTNET_ROUTE_ID, signers, version: "main" });
    const poll = createVaultEventWatcher({ rpc: new CronosRpcQuorum({ urls: proxies.map((proxy) => proxy.url), allowLoopbackHttp: true }),
      vault: bridge.vault, confirmations: CONFIRMATIONS, statePath: join(directory, "vault-events.json"), startBlock: 1 });
    const call = async (key, data) => included(chain, await signedCall(chain, key, { to: bridge.vault, data, gasLimit: 400_000n }));
    const resume = async (nonce) => call(localKeys.deployer, VAULT.encodeFunctionData("resume", [nonce, Math.floor(Date.now() / 1000) + 7_200,
      controlSignatures({ vault: bridge.vault, action: "RESUME", payloadHash: ZeroHash, nonce, deadline: Math.floor(Date.now() / 1000) + 7_200,
        keys: [keys[0], keys[1]] })]));
    const finalize = () => chain.rpc("anvil_mine", [`0x${(CONFIRMATIONS + 1).toString(16)}`]);

    await call(localKeys.guardian, VAULT.encodeFunctionData("pause"));
    await resume(0);
    await call(localKeys.guardian, VAULT.encodeFunctionData("cancelResume"));
    await finalize();
    const first = await poll();
    assert.deepEqual(first.events.map((event) => [event.event, event.severity]),
      [["VaultPaused", "critical"], ["ResumeQueued", "critical"], ["QueuedActionCancelled", "critical"]]);
    assert.equal(first.events[2].args.reason, "Guardian");
    assert.equal(first.behind, 0);
    // Nothing is reported twice.
    assert.deepEqual((await poll()).events, []);

    await resume(1);
    await chain.rpc("evm_increaseTime", [MAIN_GOVERNANCE.limitIncreaseDelay + 1]);
    await call(localKeys.deployer, VAULT.encodeFunctionData("executeResume", [1]));
    await call(localKeys.guardian, VAULT.encodeFunctionData("pause"));
    await call(localKeys.guardian, VAULT.encodeFunctionData("unpause"));
    await finalize();
    const second = await poll();
    assert.deepEqual(second.events.map((event) => event.event), ["ResumeQueued", "VaultResumed", "VaultPaused", "VaultUnpaused"]);
    assert.equal(second.recent.length, 7);
  } finally {
    await Promise.all(proxies.map((proxy) => proxy.stop()));
    await chain.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});
