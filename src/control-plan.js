import { ZeroAddress, getAddress, isAddress, recoverAddress } from "ethers";

// Field checks shared by the bridge control plans (signer-rotation.js and
// bridge-pause.js). `label` prefixes every error.

const DEAD_ADDRESS = "0x000000000000000000000000000000000000dEaD";
const DECIMAL = /^(0|[1-9][0-9]*)$/;

export function planChecks(label) {
  function fail(message) {
    throw new Error(`${label}: ${message}`);
  }

  function exactKeys(value, allowed, name) {
    if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${name} must be an object`);
    for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(`${name} has an unexpected field ${key}`);
    for (const key of allowed) if (!Object.hasOwn(value, key)) fail(`${name} is missing ${key}`);
    return value;
  }

  function decimal(value, name, { positive = true } = {}) {
    if (typeof value !== "string" || !DECIMAL.test(value)) fail(`${name} must be a canonical decimal string`);
    const number = BigInt(value);
    if (positive && number <= 0n) fail(`${name} must be positive`);
    return number;
  }

  function unix(value, name) {
    const number = decimal(value, name);
    if (number > BigInt(Number.MAX_SAFE_INTEGER)) fail(`${name} is too large`);
    return Number(number);
  }

  // Addresses are kept exactly as written: the chain's payload hash covers the
  // strings, so a plan must carry the bytes that will be submitted.
  function exactAddress(value, name) {
    if (typeof value !== "string" || value !== value.trim() || !isAddress(value) || !/^0x[0-9a-fA-F]{40}$/.test(value)) {
      fail(`${name} must be a 0x address`);
    }
    const canonical = getAddress(value);
    if (canonical === ZeroAddress || canonical === getAddress(DEAD_ADDRESS)) fail(`${name} must not be the zero or dead address`);
    return value;
  }

  function signerSet(values, name) {
    if (!Array.isArray(values) || values.length !== 3) fail(`${name} must list exactly three signers`);
    const exact = values.map((value, index) => exactAddress(value, `${name}[${index}]`));
    if (new Set(exact.map((value) => getAddress(value))).size !== 3) fail(`${name} must be three distinct addresses`);
    return exact;
  }

  return Object.freeze({ fail, exactKeys, decimal, unix, exactAddress, signerSet });
}

export function sameSigners(left, right) {
  const a = left.map((value) => getAddress(value)).sort();
  const b = right.map((value) => getAddress(value)).sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export function recovered(digest, signature) {
  try {
    return getAddress(recoverAddress(digest, signature));
  } catch {
    return null;
  }
}
