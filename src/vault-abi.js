import { Interface } from "ethers";

// The Cronos bridge vault's interface as the relayer reads it, for both the
// deployed testnet vault and the current contracts main (BRIDGE_VAULT.md).
// `paused()` stays the only source of truth for the pause: the guardian pause
// (VaultPaused, VaultUnpaused), the deployment pause and a quorum resume (now
// queued: ResumeQueued, then VaultResumed from executeResume) all go through
// OpenZeppelin Pausable, which emits Paused and Unpaused on every change.

export const VAULT_ERRORS = Object.freeze([
  // Vault, both versions.
  "InvalidAddress", "InvalidAmount", "InvalidRoute", "InvalidSignerSet", "InvalidSignerSetVersion", "InvalidNonce",
  "SignatureExpired", "InsufficientSignatures", "DuplicateSignature", "UnauthorizedSigner", "UnauthorizedGuardian",
  "BurnAlreadyProcessed", "ReleaseLimitExceeded", "DailyLimitExceeded", "InsufficientLiquidity", "UnsupportedTokenBehavior",
  "CanonicalAssetRescueForbidden",
  // Contracts main: deposit limits and governance.
  "InvalidDepositLimits", "DepositLimitExceeded", "DailyDepositLimitExceeded", "LockedAmountCapExceeded", "GuardianIsSigner",
  "GuardianIsRecoveryAdmin", "RecoveryAdminIsSigner", "InvalidDelay", "NothingQueued", "QueuedNonceMismatch",
  "QueueDelayNotElapsed", "QueuedActionExpired", "QueuedActionStale", "UnauthorizedRecoveryAdmin", "GuardianCancelLimitReached",
  "UnauthorizedCanceller", "RecoveryAdminCancelLimitReached", "RecoveryProposalBlocked", "VetoDisabledWhilePaused",
  "RecoveryInProgress",
  // OpenZeppelin.
  "EnforcedPause", "ExpectedPause", "ReentrancyGuardReentrantCall", "ECDSAInvalidSignature",
]);

const ERROR_INTERFACE = new Interface([
  ...VAULT_ERRORS.map((name) => `error ${name}()`),
  "error ECDSAInvalidSignatureLength(uint256 length)",
  "error ECDSAInvalidSignatureS(bytes32 s)",
  "error SafeERC20FailedOperation(address token)",
]);

// What a revert of `release` means for one transfer, by custom error. Every
// error has a stable code; none leaves a transfer retried forever:
// - wait: the route is held (pause) until it changes;
// - defer: this transfer waits for a condition that clears (limits,
//   liquidity, an approval past its deadline awaiting re-issue, a replay flag
//   the next round reads);
// - reject: the vault refuses this transfer forever (its recipient or
//   request), the transfer alone is parked for review;
// - halt: the stored quorum, the token or the vault does not behave as
//   reviewed; nothing more is sent until an operator looks.
// Governance errors cannot come from `release`: if one does, halt.
const RELEASE_OUTCOMES = Object.freeze({
  EnforcedPause: ["wait", "route_paused"],
  InvalidAddress: ["reject", "invalid_recipient"],
  InvalidAmount: ["reject", "invalid_release_request"],
  InvalidRoute: ["reject", "invalid_release_request"],
  BurnAlreadyProcessed: ["defer", "replay_state_unsettled"],
  InvalidSignerSetVersion: ["unavailable", "signer_set_version_mismatch"],
  SignatureExpired: ["defer", "approval_expired_awaiting_reissue"],
  ReleaseLimitExceeded: ["defer", "amount_above_release_limit"],
  DailyLimitExceeded: ["defer", "daily_release_limit_exhausted"],
  InsufficientLiquidity: ["defer", "insufficient_vault_liquidity"],
  InsufficientSignatures: ["halt", "stored_quorum_invalid"],
  DuplicateSignature: ["halt", "stored_quorum_invalid"],
  UnauthorizedSigner: ["halt", "stored_quorum_invalid"],
  ECDSAInvalidSignature: ["halt", "stored_quorum_invalid"],
  ECDSAInvalidSignatureLength: ["halt", "stored_quorum_invalid"],
  ECDSAInvalidSignatureS: ["halt", "stored_quorum_invalid"],
  UnsupportedTokenBehavior: ["halt", "unsupported_token_behavior"],
  SafeERC20FailedOperation: ["halt", "unsupported_token_behavior"],
  ReentrancyGuardReentrantCall: ["halt", "unexpected_vault_error"],
});

// The custom error name of revert data, or null (no data, unknown selector).
export function vaultErrorName(data) {
  if (typeof data !== "string" || !/^0x[0-9a-fA-F]{8}/.test(data)) return null;
  try { return ERROR_INTERFACE.parseError(data)?.name ?? null; } catch { return null; }
}

// { kind, code } for a release revert whose every origin returned the same
// known error; null when the origins gave no data, an unknown error or
// different errors (then the caller keeps its generic, deferred handling).
export function releaseRevertOutcome(errors) {
  if (!Array.isArray(errors) || errors.length < 1) return null;
  const names = errors.map(vaultErrorName);
  if (names.some((name) => name === null || name !== names[0])) return null;
  const [kind, code] = RELEASE_OUTCOMES[names[0]] ?? ["halt", "unexpected_vault_error"];
  return Object.freeze({ kind, code, error: names[0] });
}

// Runbook events (BRIDGE_VAULT.md): each is alerted on. `critical` for every
// queued action, recovery proposal, veto, cancel, pause, unpause and resume;
// `warning` for the executions, which follow a queued event already alerted.
export const VAULT_EVENTS = new Interface([
  "event LimitIncreaseQueued(uint256 maxReleaseAmount,uint256 dailyReleaseLimit,uint256 indexed governanceNonce,uint256 executableAt)",
  "event DepositLimitIncreaseQueued(uint256 maxDepositAmount,uint256 dailyDepositLimit,uint256 maxLockedAmount,uint256 indexed governanceNonce,uint256 executableAt)",
  "event SignerRotationQueued(address signerOne,address signerTwo,address signerThree,uint256 indexed governanceNonce,uint256 executableAt)",
  "event ResumeQueued(uint256 indexed governanceNonce,uint256 executableAt)",
  "event GuardianChangeQueued(address indexed newGuardian,uint256 indexed governanceNonce,uint256 executableAt)",
  "event RecoveryRotationProposed(uint256 indexed proposalId,address signerOne,address signerTwo,address signerThree,address newGuardian,uint256 executableAt)",
  "event RecoveryRotationVetoed(uint256 indexed proposalId,uint256 indexed governanceNonce)",
  "event QueuedActionCancelled(bytes32 indexed action,uint256 indexed queuedId,uint8 reason,address cancelledBy)",
  "event VaultPaused(address indexed guardian)",
  "event VaultUnpaused(address indexed guardian)",
  "event VaultResumed(uint256 indexed governanceNonce)",
  // The deployed testnet vault: rotation and guardian change take effect at
  // once (no queue), so they are critical there.
  "event SignersRotated(uint64 indexed signerSetVersion,address signerOne,address signerTwo,address signerThree,uint256 governanceNonce)",
  "event GuardianChanged(address indexed previousGuardian,address indexed newGuardian,uint256 governanceNonce)",
  "event LimitsUpdated(uint256 maxReleaseAmount,uint256 dailyReleaseLimit,uint256 governanceNonce)",
  "event DepositLimitsUpdated(uint256 maxDepositAmount,uint256 dailyDepositLimit,uint256 maxLockedAmount,uint256 governanceNonce)",
  "event LimitIncreaseExecuted(uint256 maxReleaseAmount,uint256 dailyReleaseLimit,uint256 indexed queuedNonce)",
  "event DepositLimitIncreaseExecuted(uint256 maxDepositAmount,uint256 dailyDepositLimit,uint256 maxLockedAmount,uint256 indexed queuedNonce)",
  "event GuardianChangeWithdrawn(uint256 indexed governanceNonce)",
  "event GuardianChangeExecuted(address indexed previousGuardian,address indexed newGuardian,uint256 indexed queuedNonce)",
  "event SignerRotationExecuted(uint64 indexed signerSetVersion,address signerOne,address signerTwo,address signerThree,uint256 indexed queuedNonce)",
  "event RecoveryRotationExecuted(uint256 indexed proposalId,uint64 indexed signerSetVersion,address signerOne,address signerTwo,address signerThree,address newGuardian)",
  "event ForeignTokenRescued(address indexed token,address indexed recipient,uint256 amount,uint256 governanceNonce)",
]);

const CRITICAL = new Set(["LimitIncreaseQueued", "DepositLimitIncreaseQueued", "SignerRotationQueued", "ResumeQueued",
  "GuardianChangeQueued", "RecoveryRotationProposed", "RecoveryRotationVetoed", "QueuedActionCancelled", "VaultPaused",
  "VaultUnpaused", "VaultResumed", "SignersRotated", "GuardianChanged"]);

export const CANCEL_REASONS = Object.freeze(["Guardian", "Superseded", "SignerSetChanged", "RecoveryAdmin", "GuardianChanged"]);

export const VAULT_EVENT_TOPICS = Object.freeze(VAULT_EVENTS.fragments.filter((item) => item.type === "event").map((item) => item.topicHash));

// A decoded vault log as a plain, JSON-safe alert payload (strings only), or
// null for a log that is not a known vault event.
export function vaultEventOf(log) {
  let parsed;
  try { parsed = VAULT_EVENTS.parseLog({ topics: log.topics, data: log.data }); } catch { return null; }
  if (!parsed) return null;
  const args = {};
  parsed.fragment.inputs.forEach((input, index) => {
    const value = parsed.args[index];
    args[input.name] = input.name === "reason" ? (CANCEL_REASONS[Number(value)] ?? String(value)) : String(value).toLowerCase();
  });
  return Object.freeze({
    id: `${String(log.transactionHash).toLowerCase()}:${Number(log.logIndex)}`,
    event: parsed.name,
    severity: CRITICAL.has(parsed.name) ? "critical" : "warning",
    blockNumber: Number(log.blockNumber),
    transactionHash: String(log.transactionHash).toLowerCase(),
    logIndex: Number(log.logIndex),
    args: Object.freeze(args),
  });
}
