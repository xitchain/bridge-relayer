import { isRefusalCode } from "./refusals.js";

const messages = Object.freeze({
  AUTHENTICATION: "signer transport authentication is invalid",
  TRANSPORT: "signer transport failed",
  TIMEOUT: "signer request timed out",
  HTTP: "signer returned HTTP failure",
  REFUSED: "signer refused the request",
  SIZE: "signer response exceeds size limit",
  LENGTH: "signer response exceeds size limit or has invalid content length",
  STREAM: "signer response requires a readable byte stream",
  ENCODING: "signer response contains invalid UTF-8 encoded data",
  JSON: "signer returned invalid JSON",
});
const categories = new WeakMap();

export function signerTransportError(category, refusal = null) {
  const error = new Error(messages[category]);
  delete error.stack;
  Object.defineProperty(error, "code", { value: `SIGNER_${category}`, enumerable: true });
  if (category === "REFUSED") Object.defineProperty(error, "refusal", { value: refusal, enumerable: true });
  categories.set(error, Object.freeze({ category, refusal }));
  return Object.freeze(error);
}

// A signer's explicit refusal, with its stable code (refusals.js). Any value
// outside the fixed vocabulary is an ordinary HTTP failure.
export function signerRefusalError(code) {
  return isRefusalCode(code) ? signerTransportError("REFUSED", code) : signerTransportError("HTTP");
}

// The refusal code of a refusal this module created, or null.
export function signerRefusalOf(error) {
  try {
    const entry = error && typeof error === "object" ? categories.get(error) : undefined;
    return entry?.category === "REFUSED" ? entry.refusal : null;
  } catch { return null; }
}

// Never inspect untrusted errors, including getters, causes or spoofed codes.
// Reconstruct even trusted errors so only our fixed public vocabulary escapes.
export function sanitizeSignerTransportError(error) {
  let entry;
  try { entry = error && typeof error === "object" ? categories.get(error) : undefined; } catch { entry = undefined; }
  return signerTransportError(entry?.category ?? "TRANSPORT", entry?.refusal ?? null);
}
