import { Readable } from "node:stream";
import test from "node:test";
import assert from "node:assert/strict";
import { SigningKey, computeAddress } from "ethers";

import { approvalSourceKey, buildApprovalRequest } from "../src/approvals.js";
import { DIRECTION_INBOUND, DIRECTION_OUTBOUND } from "../src/protocol.js";
import { SignerApprovalJournal } from "../src/signer-journal.js";
import { IsolatedSignerService, authorizeSignerRequest, createSignerHttpHandler, createSignerPolicy } from "../src/signer-service.js";

const KEY = new SigningKey(`0x${"11".repeat(32)}`);
const ADDRESS = computeAddress(KEY.publicKey);
const VAULT = "0x1111111111111111111111111111111111111111";

function inbound(overrides = {}) {
  return buildApprovalRequest({ direction: DIRECTION_INBOUND, payload: { destinationChainId: "xitcoin", routeId: "cronos-xitcoin-xtc-v1", sourceChainId: "25", sourceRef: `0x${"aa".repeat(32)}`, nonce: "7", destination: "xtc1zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg32rdvg9", amount: "1000000000000000000", deadlineUnix: 1_900_000_300, ...overrides } });
}

function outbound(overrides = {}) {
  return buildApprovalRequest({ direction: DIRECTION_OUTBOUND, payload: { routeId: "cronos-xitcoin-xtc-v1", chainId: 25, vault: VAULT, sourceBurnId: `0x${"bb".repeat(32)}`, recipient: "0x2222222222222222222222222222222222222222", amount: "1000000000000000000", signerSetVersion: 4, deadline: 1_900_000_300, ...overrides } });
}

function policy() {
  return createSignerPolicy({ routeIds: ["cronos-xitcoin-xtc-v1"], cronosChainIds: [25], xitcoinChainIds: ["xitcoin"], cronosVaults: [VAULT], maximumAmount: "2000000000000000000", maximumDeadlineSeconds: 600 });
}

test("authorizes only the pinned route, chain, vault, amount and deadline", () => {
  assert.equal(authorizeSignerRequest({ request: inbound(), policy: policy(), nowUnix: 1_900_000_000 }).digest, inbound().digest);
  assert.equal(authorizeSignerRequest({ request: outbound(), policy: policy(), nowUnix: 1_900_000_000 }).digest, outbound().digest);
  assert.throws(() => authorizeSignerRequest({ request: inbound({ routeId: "other-route" }), policy: policy(), nowUnix: 1_900_000_000 }), /route/);
  assert.throws(() => authorizeSignerRequest({ request: inbound({ amount: "3000000000000000000" }), policy: policy(), nowUnix: 1_900_000_000 }), /amount/);
  assert.throws(() => authorizeSignerRequest({ request: outbound({ vault: "0x3333333333333333333333333333333333333333" }), policy: policy(), nowUnix: 1_900_000_000 }), /vault/);
  assert.throws(() => authorizeSignerRequest({ request: outbound({ routeId: "other-route" }), policy: policy(), nowUnix: 1_900_000_000 }), /route/);
  assert.throws(() => authorizeSignerRequest({ request: inbound({ deadlineUnix: 1_900_001_000 }), policy: policy(), nowUnix: 1_900_000_000 }), /deadline/);
  assert.throws(() => authorizeSignerRequest({ request: inbound({ destinationChainId: "xitcoin-testnet-pq-1" }), policy: policy(), nowUnix: 1_900_000_000 }), /destination chain/);
  assert.throws(() => createSignerPolicy({ routeIds: ["cronos-xitcoin-xtc-v1"], cronosVaults: [VAULT], maximumAmount: "1" }), /Xitcoin chain IDs/);
});

test("signs only after independent canonical finality verification", async () => {
  const service = new IsolatedSignerService({ identity: "signer-one", signerAddress: ADDRESS, policy: policy(), verifySource: async (request) => ({ canonical: true, finalized: true, digest: request.digest }), signDigest: async (digest) => KEY.sign(digest).serialized, journal: new SignerApprovalJournal() });
  const approval = await service.approve(inbound(), { nowUnix: 1_900_000_000 });
  assert.equal(approval.signer, ADDRESS);
  assert.equal(approval.digest, inbound().digest);
  const unsafe = new IsolatedSignerService({ identity: "signer-two", signerAddress: ADDRESS, policy: policy(), verifySource: async () => ({ canonical: true, finalized: false }), signDigest: async (digest) => KEY.sign(digest).serialized, journal: new SignerApprovalJournal() });
  await assert.rejects(() => unsafe.approve(inbound(), { nowUnix: 1_900_000_000 }), /canonical and finalized/);
});

test("rejects a signature from an account other than the configured signer", async () => {
  const wrong = new SigningKey(`0x${"22".repeat(32)}`);
  const service = new IsolatedSignerService({ identity: "signer-one", signerAddress: ADDRESS, policy: policy(), verifySource: async () => ({ canonical: true, finalized: true }), signDigest: async (digest) => wrong.sign(digest).serialized, journal: new SignerApprovalJournal() });
  await assert.rejects(() => service.approve(inbound(), { nowUnix: 1_900_000_000 }), /wrong account/);
});

function responseCapture() {
  return { status: 0, headers: {}, body: "", writeHead(status, headers = {}) { this.status = status; this.headers = headers; return this; }, end(body = "") { this.body += body; } };
}

test("HTTP boundary requires authorization and bounded JSON", async () => {
  const service = { async approve(request) { return { accepted: request.digest }; } };
  const handler = createSignerHttpHandler({ service, authorize: async (request) => request.headers.authorization === "test-only", maximumRequestBytes: 4096 });
  const denied = Readable.from([JSON.stringify(inbound())]);
  Object.assign(denied, { method: "POST", url: "/v1/approve", headers: {} });
  const deniedResponse = responseCapture();
  await handler(denied, deniedResponse);
  assert.equal(deniedResponse.status, 401);
  assert.equal(deniedResponse.body, '{"error":"request_rejected"}');
  const encoded = JSON.stringify(inbound());
  const allowed = Readable.from([encoded]);
  Object.assign(allowed, { method: "POST", url: "/v1/approve", headers: { authorization: "test-only", "content-length": String(Buffer.byteLength(encoded)) } });
  const allowedResponse = responseCapture();
  await handler(allowed, allowedResponse);
  assert.equal(allowedResponse.status, 200);
  assert.equal(JSON.parse(allowedResponse.body).accepted, inbound().digest);
});

// Regression: an approval the vault can never execute would otherwise reach the
// submitter as a permanently unreleasable transfer.
test("signer policy refuses release recipients the vault rejects: zero, dead and the vault itself", () => {
  for (const recipient of ["0x0000000000000000000000000000000000000000", "0x000000000000000000000000000000000000dEaD",
    "0x000000000000000000000000000000000000dead", VAULT, VAULT.toLowerCase()]) {
    assert.throws(() => authorizeSignerRequest({ request: outbound({ recipient }), policy: policy(), nowUnix: 1_900_000_000 }),
      /recipient is not allowed/, recipient);
  }
  assert.equal(authorizeSignerRequest({ request: outbound(), policy: policy(), nowUnix: 1_900_000_000 }).payload.recipient,
    "0x2222222222222222222222222222222222222222");
});

test("every refusal has a stable code: in the response header and in one structured log line, never a payload", async () => {
  const lines = [];
  const journal = new SignerApprovalJournal();
  const service = new IsolatedSignerService({ identity: "signer-one", signerAddress: ADDRESS, policy: policy(),
    verifySource: async (request) => ({ canonical: true, finalized: true, digest: request.digest }),
    signDigest: async (digest) => KEY.sign(digest).serialized, journal });
  const handler = createSignerHttpHandler({ service, authorize: async (request) => request.headers.authorization === "test-only",
    maximumRequestBytes: 4096, log: (entry) => lines.push(entry) });
  const call = async (body, headers = { authorization: "test-only" }) => {
    const encoded = typeof body === "string" ? body : JSON.stringify(body);
    const request = Readable.from([encoded]);
    Object.assign(request, { method: "POST", url: "/v1/approve", headers: { ...headers, "content-length": String(Buffer.byteLength(encoded)) } });
    const response = responseCapture();
    await handler(request, response);
    return [response.status, response.headers["x-refusal-code"]];
  };
  const now = Math.floor(Date.now() / 1000);
  const fresh = (overrides) => outbound({ deadline: now + 300, ...overrides });
  assert.deepEqual(await call(fresh({ recipient: VAULT })), [400, "recipient_not_allowed"]);
  assert.deepEqual(await call(fresh({ amount: "3000000000000000000" })), [400, "amount_out_of_policy"]);
  assert.deepEqual(await call(fresh({ routeId: "other-route" })), [400, "route_not_authorized"]);
  assert.deepEqual(await call(fresh({ deadline: now - 1 })), [400, "request_expired"]);
  assert.deepEqual(await call(fresh({}), {}), [401, "unauthorized"]);
  assert.deepEqual(await call("{"), [400, "invalid_json"]);
  assert.deepEqual(await call({ direction: "sideways", payload: {} }), [400, "invalid_request"]);
  assert.deepEqual((await call(fresh({})))[0], 200);
  // A conflicting request for the signed source event, and a closed one.
  assert.deepEqual(await call(fresh({ recipient: "0x3333333333333333333333333333333333333333" })), [400, "conflicting_source_event"]);
  journal.closeSourceEvent(approvalSourceKey(fresh({ sourceBurnId: `0x${"cc".repeat(32)}` })), "refund T-1");
  assert.deepEqual(await call(fresh({ sourceBurnId: `0x${"cc".repeat(32)}` })), [400, "source_event_closed"]);
  assert.deepEqual(lines.map((line) => line.code), ["recipient_not_allowed", "amount_out_of_policy", "route_not_authorized",
    "request_expired", "unauthorized", "invalid_json", "invalid_request", "conflicting_source_event", "source_event_closed"]);
  assert.ok(lines.every((line) => line.event === "signer_request_refused" && Object.keys(line).length === 2));
});

test("the coordinator's refusals and the signers' come from one policy function", () => {
  for (const [request, code] of [[outbound({ recipient: VAULT }), "recipient_not_allowed"], [outbound({ amount: "0" }), "amount_out_of_policy"],
    [outbound({ chainId: 338 }), "chain_not_authorized"], [inbound({ sourceChainId: "338" }), "chain_not_authorized"]]) {
    assert.throws(() => authorizeSignerRequest({ request, policy: policy(), nowUnix: 1_900_000_000 }), (error) => error.code === code);
  }
});
