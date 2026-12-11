// Stable refusal codes shared by the signers and the coordinator. They name a
// rule, never a value: no amount, address, digest or payload ever appears in a
// code, a log line or a response.
//
// Permanent: the request can never be signed under the configured policy or
// the signer's journal (a refused recipient, an amount above the ceiling, a
// source event closed for a refund, a conflicting request for an already
// signed source event). The coordinator marks such a transfer `failed` once
// enough signers refuse it permanently that no quorum is possible, raises a
// critical alert, and moves on.
// Transient: anything that may clear by itself (an expired request, a source
// not yet visible, an unproven re-issue, an unavailable or unauthenticated
// transport). The coordinator retries later with a backoff.
export const PERMANENT_REFUSALS = Object.freeze([
  "amount_out_of_policy",
  "recipient_not_allowed",
  "route_not_authorized",
  "chain_not_authorized",
  "vault_not_authorized",
  "direction_not_authorized",
  "source_event_closed",
  "conflicting_source_event",
]);

export const TRANSIENT_REFUSALS = Object.freeze([
  "request_expired",
  "deadline_out_of_policy",
  "source_unverified",
  "reissue_refused",
  "reissue_unproven",
  "invalid_request",
  "unauthorized",
  "request_too_large",
  "invalid_json",
  "internal_error",
]);

const PERMANENT = new Set(PERMANENT_REFUSALS);
const KNOWN = new Set([...PERMANENT_REFUSALS, ...TRANSIENT_REFUSALS]);

export class PolicyRefusal extends Error {
  constructor(code, message = `request refused: ${code}`) {
    if (!KNOWN.has(code)) throw new Error("unknown refusal code");
    super(message);
    this.name = "PolicyRefusal";
    Object.defineProperty(this, "code", { value: code, enumerable: true });
  }
}

export function isRefusalCode(value) {
  return typeof value === "string" && KNOWN.has(value);
}

export function isPermanentRefusal(code) {
  return PERMANENT.has(code);
}

// The code of one of our own refusals, or null. Never reads getters or codes
// from arbitrary error objects.
export function refusalCodeOf(error) {
  if (!(error instanceof PolicyRefusal)) return null;
  const descriptor = Object.getOwnPropertyDescriptor(error, "code");
  return descriptor && Object.hasOwn(descriptor, "value") && KNOWN.has(descriptor.value) ? descriptor.value : null;
}
