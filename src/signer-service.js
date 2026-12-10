import { Buffer } from "node:buffer";
import { ZeroAddress, getAddress, isHexString, recoverAddress, Signature } from "ethers";

import { approvalContentHash, approvalSourceKey, buildApprovalRequest } from "./approvals.js";
import { retirementEvidence } from "./approval-retirement.js";
import { DIRECTION_INBOUND, DIRECTION_OUTBOUND, validateChainId, validateRouteId } from "./protocol.js";
import { PolicyRefusal, refusalCodeOf } from "./refusals.js";
import { SignerJournalConflict } from "./signer-journal.js";

function positiveInteger(value, label, minimum = 1) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum) {
    throw new Error(`${label} must be a safe integer >= ${minimum}`);
  }
  return number;
}

function exactString(value, label) {
  const text = String(value ?? "").trim();
  if (!text) throw new Error(`${label} is required`);
  return text;
}

function allowedSet(values, normalize, label) {
  if (!Array.isArray(values) || values.length < 1) throw new Error(`${label} are required`);
  return new Set(values.map(normalize));
}

export function createSignerPolicy({ routeIds, cronosChainIds = [25], xitcoinChainIds, cronosVaults, maximumAmount, maximumDeadlineSeconds = 900 }) {
  const routes = allowedSet(routeIds, validateRouteId, "allowed route IDs");
  const chains = allowedSet(cronosChainIds, (value) => positiveInteger(value, "Cronos chain ID"), "Cronos chain IDs");
  const destinations = allowedSet(xitcoinChainIds, validateChainId, "Xitcoin chain IDs");
  const vaults = allowedSet(cronosVaults, (value) => getAddress(value).toLowerCase(), "Cronos vaults");
  const amountLimit = BigInt(exactString(maximumAmount, "maximum amount"));
  if (amountLimit < 1n) throw new Error("maximum amount must be positive");
  const deadlineWindow = positiveInteger(maximumDeadlineSeconds, "maximum deadline window");
  return Object.freeze({ routes, chains, destinations, vaults, amountLimit, deadlineWindow });
}

// The vault refuses these release recipients forever.
const DEAD_ADDRESS = "0x000000000000000000000000000000000000dead";

function canonicalRequest(request) {
  try { return buildApprovalRequest(request); } catch { throw new PolicyRefusal("invalid_request", "approval request is invalid"); }
}

function routeOf(value) {
  try { return validateRouteId(value); } catch { throw new PolicyRefusal("route_not_authorized", "route is not authorized"); }
}

function chainOf(value, label) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw new PolicyRefusal("chain_not_authorized", `${label} is not authorized`);
  return number;
}

function addressOf(value, code, message) {
  try { return getAddress(value).toLowerCase(); } catch { throw new PolicyRefusal(code, message); }
}

// One policy, applied identically by every signer before it signs and by the
// coordinator before it asks (coordinator.js): a request this refuses is never
// sent to a signer. Each refusal carries a stable code (refusals.js).
export function authorizeSignerRequest({ request, policy, nowUnix = Math.floor(Date.now() / 1000) }) {
  if (!policy) throw new Error("signer policy is required");
  const canonical = canonicalRequest(request);
  const now = positiveInteger(nowUnix, "current time", 0);
  if (canonical.deadlineUnix < now) throw new PolicyRefusal("request_expired", "approval request has expired");
  if (canonical.deadlineUnix > now + policy.deadlineWindow) throw new PolicyRefusal("deadline_out_of_policy", "approval deadline exceeds signer policy");
  const amountText = String(canonical.payload.amount ?? "");
  if (!/^[1-9][0-9]{0,77}$/.test(amountText) || BigInt(amountText) > policy.amountLimit) {
    throw new PolicyRefusal("amount_out_of_policy", "approval amount exceeds signer policy");
  }
  if (canonical.direction === DIRECTION_INBOUND) {
    if (!policy.routes.has(routeOf(canonical.payload.routeId))) throw new PolicyRefusal("route_not_authorized", "route is not authorized");
    if (!policy.chains.has(chainOf(canonical.payload.sourceChainId, "source chain"))) throw new PolicyRefusal("chain_not_authorized", "source chain is not authorized");
    let destination;
    try { destination = validateChainId(canonical.payload.destinationChainId); } catch { destination = null; }
    if (!policy.destinations.has(destination)) throw new PolicyRefusal("chain_not_authorized", "destination chain is not authorized");
  } else if (canonical.direction === DIRECTION_OUTBOUND) {
    if (!policy.routes.has(routeOf(canonical.payload.routeId))) throw new PolicyRefusal("route_not_authorized", "route is not authorized");
    if (!policy.chains.has(chainOf(canonical.payload.chainId, "destination chain"))) throw new PolicyRefusal("chain_not_authorized", "destination chain is not authorized");
    const vault = addressOf(canonical.payload.vault, "vault_not_authorized", "destination vault is not authorized");
    if (!policy.vaults.has(vault)) throw new PolicyRefusal("vault_not_authorized", "destination vault is not authorized");
    // Never sign an unreleasable approval.
    const recipient = addressOf(canonical.payload.recipient, "recipient_not_allowed", "release recipient is not allowed");
    if (recipient === ZeroAddress || recipient === DEAD_ADDRESS || recipient === vault) {
      throw new PolicyRefusal("recipient_not_allowed", "release recipient is not allowed");
    }
  } else {
    throw new PolicyRefusal("direction_not_authorized", "approval direction is not authorized");
  }
  return canonical;
}

// The journal's refusals, by rule. A closed source event (a refund) and a
// conflicting request for an already signed source event are permanent; the
// re-issue rules may clear once the previous approval has expired.
function journalPlan(journal, input) {
  try {
    return journal.plan(input);
  } catch (error) {
    if (!(error instanceof SignerJournalConflict)) throw error;
    if (/closed/.test(error.message)) throw new PolicyRefusal("source_event_closed", error.message);
    if (/conflicting request/.test(error.message)) throw new PolicyRefusal("conflicting_source_event", error.message);
    throw new PolicyRefusal("reissue_refused", error.message);
  }
}

export class IsolatedSignerService {
  // journal: a SignerApprovalJournal (signer-journal.js). It is mandatory: a
  // signer that keeps no record of what it signed can be asked to sign two
  // different requests for one source event.
  // verifyRetirement: the destination check (approval-retirement.js) that an
  // explicit re-issue needs before signing. Without it every re-issue is
  // refused.
  constructor({ identity, signerAddress, policy, verifySource, signDigest, journal, verifyRetirement }) {
    this.identity = exactString(identity, "signer identity");
    this.signerAddress = getAddress(signerAddress);
    if (!policy) throw new Error("signer policy is required");
    if (typeof verifySource !== "function") throw new Error("source verifier is required");
    if (typeof signDigest !== "function") throw new Error("external digest signer is required");
    if (!journal || typeof journal.plan !== "function" || typeof journal.record !== "function") {
      throw new Error("durable signer approval journal is required");
    }
    if (verifyRetirement !== undefined && typeof verifyRetirement !== "function") throw new Error("retirement verifier must be a function");
    this.journal = journal;
    this.verifyRetirement = verifyRetirement;
    this.policy = policy;
    this.verifySource = verifySource;
    this.signDigest = signDigest;
  }

  async approve(request, { nowUnix = Math.floor(Date.now() / 1000) } = {}) {
    const canonical = authorizeSignerRequest({ request, policy: this.policy, nowUnix });
    const sourceKey = approvalSourceKey(canonical);
    const contentHash = approvalContentHash(canonical);
    const reissue = request && typeof request === "object" && Object.hasOwn(request, "reissue") ? request.reissue : null;
    const plan = journalPlan(this.journal, { sourceKey, contentHash, digest: canonical.digest, deadline: canonical.deadlineUnix, nowUnix, reissue });
    if (plan.action === "reuse") {
      return Object.freeze({ signer: this.signerAddress, digest: canonical.digest, signature: plan.signature });
    }
    let verification;
    try { verification = await this.verifySource(canonical); } catch { throw new PolicyRefusal("source_unverified", "source transfer is not canonical and finalized"); }
    if (!verification || verification.canonical !== true || verification.finalized !== true) {
      throw new PolicyRefusal("source_unverified", "source transfer is not canonical and finalized");
    }
    if (verification.digest && String(verification.digest).toLowerCase() !== canonical.digest) {
      throw new PolicyRefusal("source_unverified", "source verification digest mismatch");
    }
    // An explicit re-issue: this signer checks on the destination itself that
    // no approval with a deadline up to retireAfter can still be used.
    let evidence;
    if (plan.action === "reissue") {
      if (!this.verifyRetirement) throw new PolicyRefusal("reissue_unproven", "re-issue requires a destination retirement verifier");
      try {
        evidence = retirementEvidence(await this.verifyRetirement({ request: canonical, previousDeadlineUnix: plan.retireAfter }), plan.retireAfter);
      } catch { throw new PolicyRefusal("reissue_unproven", "previous approval is not provably retired on the destination"); }
    }
    const raw = await this.signDigest(canonical.digest, Object.freeze({ identity: this.identity, direction: canonical.direction }));
    if (!isHexString(raw, 65)) throw new Error("external signer returned an invalid signature");
    const signature = Signature.from(raw).serialized;
    if (getAddress(recoverAddress(canonical.digest, signature)) !== this.signerAddress) {
      throw new Error("external signer returned a signature for the wrong account");
    }
    // Persist before release; a failed conditional write discards the signature.
    this.journal.record({
      sourceKey, direction: canonical.direction, contentHash, digest: canonical.digest,
      deadline: canonical.deadlineUnix, signature, nowUnix,
      ...(plan.action === "reissue" ? { reissue: { replacedDigest: plan.replacedDigest, declared: plan.declared,
        retireAfter: plan.retireAfter, evidence } } : {}),
    });
    return Object.freeze({ signer: this.signerAddress, digest: canonical.digest, signature });
  }
}

// The stable code of a refusal at the HTTP boundary: never a message, value
// or payload.
export function signerRefusalCode(error) {
  return refusalCodeOf(error) ?? "internal_error";
}

function statusFor(code) {
  if (code === "unauthorized") return 401;
  if (code === "internal_error") return 500;
  return 400;
}

function defaultLog(entry) {
  process.stderr.write(`${JSON.stringify(entry)}\n`);
}

export function createSignerHttpHandler({ service, authorize, path = "/v1/approve", policyPath = "/v1/policy", maximumRequestBytes = 16_384, log = defaultLog }) {
  if (!service || typeof service.approve !== "function") throw new Error("signer service is required");
  if (typeof authorize !== "function") throw new Error("transport authorization is required");
  if (typeof log !== "function") throw new Error("signer log is required");
  const limit = positiveInteger(maximumRequestBytes, "maximum request size");
  return async function signerHttpHandler(request, response) {
    try {
      const policyRequest = request.method === "GET" && request.url === policyPath && service.policy;
      if (!policyRequest && (request.method !== "POST" || request.url !== path)) { response.writeHead(404).end(); return; }
      if (await authorize(request) !== true) throw new PolicyRefusal("unauthorized", "transport authorization failed");
      if (policyRequest) {
        // Public values only, so the coordinator can check that it applies
        // the same ceiling before it starts.
        const encoded = JSON.stringify({ maximumAmount: service.policy.amountLimit.toString(), maximumDeadlineSeconds: service.policy.deadlineWindow });
        response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(encoded) });
        response.end(encoded);
        return;
      }
      const declared = Number(request.headers["content-length"] ?? 0);
      if (!Number.isSafeInteger(declared) || declared < 0 || declared > limit) throw new PolicyRefusal("request_too_large", "request exceeds size limit");
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += Buffer.byteLength(chunk);
        if (size > limit) throw new PolicyRefusal("request_too_large", "request exceeds size limit");
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new PolicyRefusal("invalid_json", "request contains invalid JSON"); }
      const approval = await service.approve(body);
      const encoded = JSON.stringify(approval);
      response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(encoded) });
      response.end(encoded);
    } catch (error) {
      // Only the stable code leaves the signer: in the response header for the
      // coordinator, and in one structured log line for the operator.
      const code = signerRefusalCode(error);
      try { log(Object.freeze({ event: "signer_request_refused", code })); } catch { /* Logging never changes the answer. */ }
      const encoded = JSON.stringify({ error: "request_rejected" });
      response.writeHead(statusFor(code), { "content-type": "application/json", "content-length": Buffer.byteLength(encoded),
        "x-refusal-code": code });
      response.end(encoded);
    }
  };
}
