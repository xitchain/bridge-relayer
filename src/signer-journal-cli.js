#!/usr/bin/env node
// Operator tool for one signer's approval journal. It never signs anything.
//   show  --config <signer.json> --deposit-id 0x<depositId>
//   close --config <signer.json> --deposit-id 0x<depositId> --reason <reason>
// The journal path and the Cronos chain ID come from the signer's own
// root-owned configuration. The source key is computed here exactly as the
// chain computes its attestation ID (protocol.js sourceDepositKey:
// sha256("xitcoin-bridge-source-deposit-v1" \0 <Cronos chain ID> \0 <depositId>)),
// so it can never be taken for the wrong chain. Raw source keys are refused.
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

import { sourceDepositKey } from "./protocol.js";
import { loadSignerConfig } from "./signer-bootstrap.js";
import { SignerApprovalJournal } from "./signer-journal.js";

const USAGE = "usage: signer-journal-cli show|close --config /etc/xitcoin-bridge/signer-N.json --deposit-id 0x<depositId> [--reason <text>]\n";

function options(args) {
  const [action, ...rest] = args;
  if (!["show", "close"].includes(action)) throw new Error("usage");
  const values = new Map();
  for (let index = 0; index < rest.length; index += 2) {
    const [name, value] = [rest[index], rest[index + 1]];
    if (!["--config", "--deposit-id", "--reason"].includes(name) || values.has(name) || typeof value !== "string") throw new Error("usage");
    values.set(name, value);
  }
  const config = values.get("--config"), depositId = String(values.get("--deposit-id") ?? "");
  if (!isAbsolute(String(config ?? "")) || !/^0x[0-9a-fA-F]{64}$/.test(depositId)) throw new Error("usage");
  if ((action === "close") !== values.has("--reason")) throw new Error("usage");
  return { action, config, depositId: depositId.toLowerCase(), reason: values.get("--reason") };
}

export async function runSignerJournalCli(args, { stdout = process.stdout, stderr = process.stderr,
  loadConfig = loadSignerConfig, open = (path) => new SignerApprovalJournal(path) } = {}) {
  let journal;
  try {
    const { action, config: configPath, depositId, reason } = options(args);
    const config = await loadConfig(configPath);
    const sourceChainId = String(config.policy.cronosChainId);
    const sourceKey = sourceDepositKey({ sourceChainId, sourceRef: depositId });
    journal = open(config.journalPath);
    const row = action === "show" ? journal.get(sourceKey) : journal.closeSourceEvent(sourceKey, reason);
    stdout.write(`${JSON.stringify({ sourceChainId, depositId, sourceKey, row: row ?? null })}\n`);
    return 0;
  } catch {
    stderr.write(USAGE);
    return 1;
  } finally {
    journal?.shutdown();
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runSignerJournalCli(process.argv.slice(2));
}
