import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  CometBftHttpClient,
  connectCronosProviders,
  connectXitcoinClients,
  decodeXitcoinOutboundBlock,
  decodeXitcoinOutboundTransaction,
} from "../src/network.js";
import { TRANSPORT_LIMITS, XITCOIN_RESPONSE_BYTES } from "../src/bounded-transport.js";

const blockHash = `0x${"11".repeat(32)}`;
const txHash = `0x${"22".repeat(32)}`;

function json(result, status = 200, headers = {}) {
  return new Response(JSON.stringify(result), { status, headers: { "content-type": "application/json", ...headers } });
}

function rpcFetch(calls, overrides = {}) {
  return async (target, options) => {
    const url = new URL(target);
    calls.push({ path: url.pathname, search: url.search, options });
    if (overrides[url.pathname]) return overrides[url.pathname](url);
    if (url.pathname === "/status") return json({ result: {
      node_info: { network: "xitcoin-testnet-pq-1" },
      sync_info: { latest_block_height: "102", catching_up: false },
    } });
    if (url.pathname === "/block") return json({ result: {
      block_id: { hash: blockHash.slice(2).toUpperCase() },
      block: { header: { height: url.searchParams.get("height") } },
    } });
    if (url.pathname === "/block_results") return json({ result: {
      height: url.searchParams.get("height"),
      txs_results: [],
    } });
    if (url.pathname === "/tx") return json({ result: { height: "90", tx_result: { events: [] } } });
    throw new Error(`unexpected path ${url.pathname}`);
  };
}

function client(fetchImpl = rpcFetch([])) {
  return new CometBftHttpClient({
    url: "https://rpc-a.example.test",
    chainId: "xitcoin-testnet-pq-1",
    decodeBlock: ({ height }) => height === 90 ? [{
      routeId: "route", transactionHash: txHash, messageIndex: 0, requestId: blockHash,
      sender: "xtc1yg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3z97g2qj", destination: "0x3333333333333333333333333333333333333333",
      amount: "10", nonce: "1",
    }] : [],
    decodeTransaction: () => [{
      routeId: "route", messageIndex: 0, requestId: blockHash,
      sender: "xtc1yg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3z97g2qj", destination: "0x3333333333333333333333333333333333333333",
      amount: "10", nonce: "1",
    }],
    fetchImpl,
  });
}

test("connects only independent Cronos providers on the pinned chain", async () => {
  const created = [];
  const providers = await connectCronosProviders({
    urls: ["https://rpc-a.example.test", "https://rpc-b.example.test"],
    chainId: 25,
    providerFactory(url) {
      created.push(url);
      return { async send(method) { assert.equal(method, "eth_chainId"); return "0x19"; } };
    },
  });
  assert.equal(providers.length, 2);
  assert.equal(created.length, 2);
  await assert.rejects(() => connectCronosProviders({
    urls: ["https://rpc-a.example.test/one", "https://rpc-a.example.test/two"],
    providerFactory() { return { async send() { return "0x19"; } }; },
  }), /independent origins/);
  await assert.rejects(() => connectCronosProviders({
    urls: ["https://rpc-a.example.test", "https://rpc-b.example.test"],
    providerFactory() { return { async send() { return "0x1"; } }; },
  }), /unexpected Cronos chain ID/);
  // One origin on another chain is enough to refuse.
  let call = 0;
  await assert.rejects(() => connectCronosProviders({
    urls: ["https://rpc-a.example.test", "https://rpc-b.example.test"], chainId: 338,
    providerFactory() { const answer = call++ === 0 ? "0x152" : "0x19"; return { async send() { return answer; } }; },
  }), /unexpected Cronos chain ID/);
});

test("CometBFT client verifies identity and produces watcher-compatible records", async () => {
  const calls = [];
  const adapter = client(rpcFetch(calls));
  assert.deepEqual(await adapter.status(), { chainId: "xitcoin-testnet-pq-1", height: 102 });
  assert.deepEqual(await adapter.block(90), { height: 90, hash: blockHash, transactionHashes: [] });
  const events = await adapter.outboundTransfers(90, 91);
  assert.equal(events.length, 1);
  assert.equal(events[0].blockHeight, 90);
  assert.equal(events[0].blockHash, blockHash);
  const event = await adapter.outboundTransfer(txHash, 0, blockHash);
  assert.equal(await adapter.outboundTransfer(txHash, 0, txHash), null);
  assert.equal(event.transactionHash, txHash);
  assert.equal(event.blockHeight, 90);
  assert.ok(calls.every((call) => call.options.redirect === "error"));
});

test("CometBFT client rejects wrong networks, oversized responses and embedded credentials", async () => {
  const wrong = client(rpcFetch([], {
    "/status": () => json({ result: {
      node_info: { network: "wrong" }, sync_info: { latest_block_height: "10", catching_up: false },
    } }),
  }));
  await assert.rejects(() => wrong.status(), /unexpected Xitcoin chain ID/);

  const oversized = new CometBftHttpClient({
    url: "https://rpc-a.example.test",
    chainId: "xitcoin-testnet-pq-1",
    decodeBlock: () => [],
    decodeTransaction: () => [],
    maxResponseBytes: 10,
    fetchImpl: async () => json({ result: {} }, 200, { "content-length": "100" }),
  });
  await assert.rejects(() => oversized.status(), /size limit/);

  assert.throws(() => new CometBftHttpClient({
    url: "https://user:password@rpc.example.test",
    chainId: "chain",
    decodeBlock: () => [],
    decodeTransaction: () => [],
  }), /credentials/);
});

test("default CometBFT transport does not depend on global fetch", () => {
  const adapter = new CometBftHttpClient({
    url: "https://rpc-a.example.test",
    chainId: "xitcoin-testnet-pq-1",
    decodeBlock: () => [],
    decodeTransaction: () => [],
  });

  assert.equal(typeof adapter.fetch, "function");
  assert.notEqual(adapter.fetch, globalThis.fetch);
});

test("Xitcoin client collection requires independent HTTPS origins", () => {
  const options = {
    chainId: "xitcoin-testnet-pq-1",
    decodeBlock: () => [],
    decodeTransaction: () => [],
    fetchImpl: rpcFetch([]),
  };
  assert.equal(connectXitcoinClients({
    ...options, urls: ["https://rpc-a.example.test", "https://rpc-b.example.test"],
  }).length, 2);
  assert.throws(() => connectXitcoinClients({
    ...options, urls: ["http://rpc-a.example.test", "https://rpc-b.example.test"],
  }), /HTTPS/);
});

test("canonical decoder reads only successful bridge_outbound_burned events", () => {
  const transaction = Buffer.from("canonical transaction");
  const transactionHash = `0x${createHash("sha256").update(transaction).digest("hex")}`;
  const event = {
    type: "bridge_outbound_burned",
    attributes: [
      { key: "request_id", value: blockHash.slice(2) },
      { key: "route_id", value: "cronos-xitcoin-xtc-v1" },
      { key: "sender", value: "xtc1yg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3z97g2qj" },
      { key: "destination", value: "0x3333333333333333333333333333333333333333" },
      { key: "amount", value: "900" },
      { key: "nonce", value: "4" },
      { key: "msg_index", value: "2" },
    ],
  };
  const [record] = decodeXitcoinOutboundBlock({
    transactionHashes: [transactionHash],
    results: { txs_results: [{ code: 0, events: [event] }] },
  });
  assert.equal(record.requestId, blockHash);
  assert.equal(record.transactionHash, transactionHash);
  assert.equal(record.messageIndex, 2);
  assert.equal(record.amount, "900");
  assert.deepEqual(decodeXitcoinOutboundBlock({
    transactionHashes: [transactionHash],
    results: { txs_results: [{ code: 1, events: [event] }] },
  }), []);
  assert.equal(decodeXitcoinOutboundTransaction({
    transactionHash,
    result: { tx_result: { code: 0, events: [event] } },
  })[0].nonce, "4");
});

test("canonical decoder rejects incomplete, duplicate and unbound results", () => {
  const base = {
    type: "bridge_outbound_burned",
    attributes: [
      { key: "request_id", value: blockHash.slice(2) },
      { key: "route_id", value: "route" },
    ],
  };
  assert.throws(() => decodeXitcoinOutboundBlock({
    transactionHashes: [txHash], results: { txs_results: [{ code: 0, events: [base] }] },
  }), /incomplete/);
  assert.throws(() => decodeXitcoinOutboundBlock({
    transactionHashes: [], results: { txs_results: [{ code: 0, events: [] }] },
  }), /counts disagree/);
  assert.throws(() => decodeXitcoinOutboundTransaction({
    transactionHash: txHash,
    result: { tx_result: { code: 0, events: [{
      ...base,
      attributes: [...base.attributes, { key: "route_id", value: "duplicate" }],
    }] } },
  }), /duplicate/);
});

test("non-canonical outbound values are skipped and reported without stalling the block", async () => {
  const event = (overrides = {}) => ({ type: "bridge_outbound_burned", attributes: Object.entries({
    request_id: blockHash.slice(2), route_id: "route", sender: "xtc1yg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3z97g2qj",
    destination: "0x3333333333333333333333333333333333333333", amount: "900", nonce: "4", ...overrides,
  }).map(([key, value]) => ({ key, value })) });
  const alerts = [];
  const other = `0x${"cd".repeat(32)}`;
  const records = decodeXitcoinOutboundBlock({ height: 7, transactionHashes: [txHash, other], onSkip: (alert) => alerts.push(alert),
    results: { txs_results: [
      { code: 0, events: [event({ amount: "010" }), event({ msg_index: "1", nonce: "5" })] },
      { code: 0, events: [event({ nonce: "0" }), event({ destination: "0x123" }), event({ request_id: "zz" }),
        event({ msg_index: "01" }), event({ amount: "1".repeat(79) }), event({ destination: "0x0000000000000000000000000000000000000000" })] },
    ] } });
  assert.equal(records.length, 1);
  assert.equal(records[0].nonce, "5"); assert.equal(records[0].messageIndex, 1);
  assert.deepEqual(alerts.map((alert) => alert.reason), ["noncanonical_amount", "noncanonical_nonce", "noncanonical_destination",
    "noncanonical_request_id", "noncanonical_message_index", "noncanonical_amount", "noncanonical_destination"]);
  assert.ok(alerts.every((alert) => alert.alert === "xitcoin_outbound_event_skipped" && alert.height === 7 && Object.isFrozen(alert)));
  assert.deepEqual([alerts[0].transactionHash, alerts[0].messageIndex], [txHash, 0]);
  assert.deepEqual([alerts[1].transactionHash, alerts[1].messageIndex], [other, 0]);
  const fromTransaction = [];
  assert.deepEqual(decodeXitcoinOutboundTransaction({ transactionHash: txHash, onSkip: (alert) => fromTransaction.push(alert),
    result: { tx_result: { code: 0, events: [event({ amount: "010" })] } } }), []);
  assert.equal(fromTransaction[0].reason, "noncanonical_amount");
  // Structural problems still stop the scan.
  assert.throws(() => decodeXitcoinOutboundBlock({ transactionHashes: [txHash], onSkip: () => {},
    results: { txs_results: [{ code: 0, events: [{ type: "bridge_outbound_burned", attributes: [{ key: "amount", value: "010" }] }] }] } }), /incomplete/);
  // Without a handler the alert is still written, never dropped.
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { written.push(String(chunk)); return true; };
  try { decodeXitcoinOutboundBlock({ transactionHashes: [txHash], results: { txs_results: [{ code: 0, events: [event({ amount: "010" })] }] } }); }
  finally { process.stderr.write = original; }
  assert.match(written.join(""), /"alert":"xitcoin_outbound_event_skipped".*"reason":"noncanonical_amount"/);
});

test("CometBFT client passes its skipped-event handler to the canonical decoders", async () => {
  const seen = [];
  const decode = (input) => { seen.push(input.onSkip); return []; };
  const onSkip = () => {};
  const client = new CometBftHttpClient({ url: "https://xitcoin.example", chainId: "xitcoin-testnet-pq-1", decodeBlock: decode,
    decodeTransaction: decode, onSkip, fetchImpl: async (target) => {
      const path = new URL(target).pathname;
      const result = path === "/block" ? { block: { header: { height: "3" }, data: { txs: [] } }, block_id: { hash: "AB".repeat(32) } }
        : path === "/block_results" ? { height: "3", txs_results: [] } : { height: "3", tx_result: { code: 0, events: [] } };
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ jsonrpc: "2.0", id: -1, result }) };
    } });
  await client.outboundTransfers(3, 3);
  await client.outboundTransfer(txHash, 0, blockHash);
  assert.deepEqual(seen, [onSkip, onSkip]);
  assert.throws(() => new CometBftHttpClient({ url: "https://x.example", chainId: "c", decodeBlock: decode, decodeTransaction: decode, onSkip: 1 }));
});

async function localServer(handler) {
  const { createServer } = await import("node:http");
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}`, other: `http://localhost:${server.address().port}` };
}

// Audit regression: with staticNetwork the chain check never queried the
// origins, so chain-25 origins were accepted for chain 338.
test("ethers providers ask every origin for its chain ID over the bounded transport", async () => {
  const methods = [];
  const { server, url, other } = await localServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => { const call = JSON.parse(body); methods.push([call.method, request.headers["accept-encoding"]]);
      response.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result: call.method === "eth_chainId" ? "0x19" : "0x1" })); });
  });
  try {
    await assert.rejects(() => connectCronosProviders({ urls: [url, other], chainId: 338, allowHttp: true }), /unexpected Cronos chain ID/);
    assert.deepEqual(methods, [["eth_chainId", "identity"], ["eth_chainId", "identity"]]);
    const providers = await connectCronosProviders({ urls: [url, other], chainId: 25, allowHttp: true });
    assert.equal(await providers[0].getBlockNumber(), 1);
  } finally { server.close(); }
});

// Audit regression: ethers' HTTP client followed redirects and inflated a
// gzip body without bound before any size check.
test("Xitcoin clients and ethers providers never follow redirects or inflate unbounded bodies", async () => {
  const { gzipSync } = await import("node:zlib");
  const bomb = gzipSync(Buffer.alloc(64 * 1024 * 1024, 0x20));
  let redirects = 0;
  const { server, url, other } = await localServer((request, response) => {
    if (request.url.startsWith("/status") && redirects++ === 0) {
      response.writeHead(302, { location: `${url}/status?r=1` }); response.end(); return;
    }
    response.writeHead(200, { "content-encoding": "gzip", "content-type": "application/json" });
    response.end(bomb);
  });
  try {
    const [first] = connectXitcoinClients({ urls: [url, other], allowHttp: true, chainId: "xitcoin-testnet-pq-1",
      decodeBlock: decodeXitcoinOutboundBlock, decodeTransaction: () => [] });
    await assert.rejects(() => first.status(), (error) => error.code === "http_status" && error.httpStatus === 302);
    const before = process.memoryUsage().rss;
    // The compressed bytes are what the transport counts: the body is read as
    // is (identity), never inflated, so it is either refused or invalid JSON.
    await assert.rejects(() => first.status());
    await assert.rejects(() => connectCronosProviders({ urls: [url, other], chainId: 338, allowHttp: true }));
    assert.ok(process.memoryUsage().rss - before < 32 * 1024 * 1024);
    assert.equal(redirects, 2, "the redirect was not followed");
  } finally { server.close(); }
});

test("signer and coordinator watchers use bounded Cronos providers after an eth_chainId check on every origin", async () => {
  const { connectBoundedCronosProviders } = await import("../src/cronos-source.js");
  const { buildSignerRuntime } = await import("../src/signer-bootstrap.js");
  const { buildApprovalOnlyCoordinator } = await import("../src/coordinator-bootstrap.js");
  let chain = "0x19";
  const { server, url, other } = await localServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => { const call = JSON.parse(body);
      response.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result: call.method === "eth_chainId" ? chain : "0x10" })); });
  });
  try {
    await assert.rejects(() => connectBoundedCronosProviders({ urls: [url, other], chainId: 338, allowLoopbackHttp: true }),
      (error) => error.code === "cronos_mainnet_rejected");
    await assert.rejects(() => connectBoundedCronosProviders({ urls: [url, other], chainId: 25, allowLoopbackHttp: true }), /unexpected/);
    chain = "0x152";
    const providers = await connectBoundedCronosProviders({ urls: [url, other], chainId: 338, allowLoopbackHttp: true });
    assert.deepEqual(await Promise.all(providers.map((provider) => provider.getBlockNumber())), [16, 16]);
  } finally { server.close(); }
  // Defaults of both runtimes (no ethers provider).
  const source = (await import("node:fs/promises")).readFile;
  for (const file of ["signer-bootstrap.js", "coordinator-bootstrap.js"]) {
    const text = await source(new URL(`../src/${file}`, import.meta.url), "utf8");
    assert.match(text, /connectCronos = connectBoundedCronosProviders/);
    assert.doesNotMatch(text, /connectCronosProviders/);
  }
  assert.equal(typeof buildSignerRuntime, "function");
  assert.equal(typeof buildApprovalOnlyCoordinator, "function");
});

// One burn event as a nested authz execution emits it: the SDK adds its own
// attribute once per level, and every nested message keeps the outer index.
function nestedBurn(request, amount, extra = []) {
  const attribute = (key, value) => ({ key, value, index: true });
  return { type: "bridge_outbound_burned", attributes: [attribute("request_id", request), attribute("route_id", "route"),
    attribute("sender", "xtc1yg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3z97g2qj"), attribute("destination", "0x3333333333333333333333333333333333333333"),
    attribute("amount", amount), attribute("nonce", "1"), attribute("authz_msg_index", "0"), attribute("authz_msg_index", "1"), ...extra,
    attribute("msg_index", "0")] };
}

test("several burns under one message index are each found by their request ID", async () => {
  const [first, second] = ["44", "55"].map((byte) => byte.repeat(32));
  const events = [nestedBurn(first, "10"), nestedBurn(second, "20", [{ key: "added_later", value: "x" }, { key: "added_later", value: "y" }])];
  const adapter = new CometBftHttpClient({ url: "https://rpc-a.example.test", chainId: "xitcoin-testnet-pq-1",
    decodeBlock: decodeXitcoinOutboundBlock, decodeTransaction: decodeXitcoinOutboundTransaction, onSkip: () => {},
    fetchImpl: rpcFetch([], { "/tx": () => json({ result: { height: "90", tx_result: { code: 0, events } } }) }) });
  assert.equal((await adapter.outboundTransfer(txHash, 0, `0x${first}`)).amount, "10");
  assert.equal((await adapter.outboundTransfer(txHash, 0, `0x${second}`)).amount, "20");
  assert.equal(await adapter.outboundTransfer(txHash, 0, `0x${"66".repeat(32)}`), null);
  assert.equal(await adapter.outboundTransfer(txHash, 1, `0x${first}`), null);
});

test("every reader of a Xitcoin block accepts the largest block the chain can produce", () => {
  const largest = Math.ceil(22_020_096 / 3) * 4;
  assert.ok(XITCOIN_RESPONSE_BYTES > largest * 1.5);
  assert.ok(XITCOIN_RESPONSE_BYTES <= TRANSPORT_LIMITS.maxBytes);
});
