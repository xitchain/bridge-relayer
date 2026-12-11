import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const units = [
  "xitcoin-bridge-signer@.service",
  "xitcoin-bridge-coordinator.service",
  "xitcoin-bridge-submitter@.service",
  "xitcoin-bridge-submitter-cronos-testnet.service",
  "xitcoin-bridge-submitter-xitcoin-testnet.service",
  "xitcoin-bridge-reconciler.service",
  "xitcoin-bridge-collect-fees-xitcoin-testnet.service",
];

test("runs every Node runtime without JIT under executable-memory denial", async () => {
  for (const unit of units) {
    const body = await readFile(new URL(`../ops/systemd/${unit}`, import.meta.url), "utf8");
    assert.match(body, /^MemoryDenyWriteExecute=true$/m);
    const command = body.match(/^ExecStart=(.+)$/m)?.[1] ?? "";
    assert.match(command, /^\/opt\/xitcoin-bridge-node\/24\.19\.0\/bin\/node --jitless /);
    assert.doesNotMatch(command, /\/usr\/bin\/env node/);
  }
});

test("Cronos testnet submitter template is hardened, credentialed and never restarts", async () => {
  const body = await readFile(new URL("../ops/systemd/xitcoin-bridge-submitter-cronos-testnet.service", import.meta.url), "utf8");
  assert.match(body, /^ExecStart=\S+ --jitless \/opt\/xitcoin-bridge-relayer\/current\/src\/submitter-cli\.js start cronos \/etc\/xitcoin-bridge\/submitter-cronos\.json$/m);
  assert.match(body, /^User=xitcoin-bridge-submitter-cronos$/m);
  assert.match(body, /^LoadCredentialEncrypted=keystore-password:/m);
  for (const line of ["Restart=no", "LimitCORE=0", "UMask=0077", "StateDirectoryMode=0700", "IPAddressDeny=any",
    "IPAddressAllow=localhost", "NoNewPrivileges=true", "ProtectSystem=strict", "CapabilityBoundingSet="]) {
    assert.match(body, new RegExp(`^${line}$`, "m"), line);
  }
  assert.doesNotMatch(body, /^Environment/m);
  assert.doesNotMatch(body, /PRIVATE_KEY|MNEMONIC|--password/i);
  assert.doesNotMatch(body, /start xitcoin/);
});

test("Xitcoin testnet submitter template is hardened, credentialed and never restarts", async () => {
  const body = await readFile(new URL("../ops/systemd/xitcoin-bridge-submitter-xitcoin-testnet.service", import.meta.url), "utf8");
  assert.match(body, /^ExecStart=\S+ --jitless \/opt\/xitcoin-bridge-relayer\/current\/src\/submitter-cli\.js start xitcoin \/etc\/xitcoin-bridge\/submitter-xitcoin\.json$/m);
  assert.match(body, /^User=xitcoin-bridge-submitter-xitcoin$/m);
  assert.match(body, /^LoadCredentialEncrypted=keystore-password:\/etc\/credstore\.encrypted\/xitcoin-bridge-submitter-xitcoin-keystore-password$/m);
  assert.match(body, /^StateDirectory=xitcoin-bridge\/submitter-xitcoin$/m);
  for (const line of ["Restart=no", "LimitCORE=0", "UMask=0077", "StateDirectoryMode=0700", "IPAddressDeny=any",
    "IPAddressAllow=localhost", "NoNewPrivileges=true", "ProtectSystem=strict", "CapabilityBoundingSet="]) {
    assert.match(body, new RegExp(`^${line}$`, "m"), line);
  }
  assert.doesNotMatch(body, /^Environment/m);
  assert.doesNotMatch(body, /PRIVATE_KEY|MNEMONIC|--password/i);
  assert.doesNotMatch(body, /start cronos|submitter-cronos/);
});

test("signer and coordinator never dump core and run under the system-service call filter", async () => {
  for (const unit of ["xitcoin-bridge-signer@.service", "xitcoin-bridge-coordinator.service"]) {
    const body = await readFile(new URL(`../ops/systemd/${unit}`, import.meta.url), "utf8");
    for (const line of ["LimitCORE=0", "SystemCallFilter=@system-service", "SystemCallErrorNumber=EPERM", "SystemCallArchitectures=native",
      "NoNewPrivileges=true", "ProtectSystem=strict", "MemoryDenyWriteExecute=true", "CapabilityBoundingSet="]) {
      assert.match(body, new RegExp(`^${line}$`, "m"), `${unit}: ${line}`);
    }
  }
});

test("the reconciler cannot write the coordinator's store", async () => {
  const body = await readFile(new URL("../ops/systemd/xitcoin-bridge-reconciler.service", import.meta.url), "utf8");
  assert.match(body, /^ReadWritePaths=\/var\/lib\/xitcoin-bridge\/reconciler$/m);
  assert.doesNotMatch(body, /^ReadWritePaths=.*coordinator/m);
});

test("the reconciler's relay group can read the coordinator's store, never write it", async () => {
  const coordinator = await readFile(new URL("../ops/systemd/xitcoin-bridge-coordinator.service", import.meta.url), "utf8");
  for (const line of ["Group=xitcoin-bridge-relay", "UMask=0027", "StateDirectory=xitcoin-bridge/coordinator", "StateDirectoryMode=0750"]) {
    assert.match(coordinator, new RegExp(`^${line}$`, "m"), line);
  }
  assert.doesNotMatch(coordinator, /^UMask=00[0-2][0-6]$/m);
  // Existing 0600 store files are healed at every start, without root.
  const heal = coordinator.match(/^ExecStartPre=(.*)$/m)?.[1];
  assert.ok(heal, "ExecStartPre");
  assert.doesNotMatch(heal, /^[+!]/);
  for (const part of ["cd /var/lib/xitcoin-bridge/coordinator", "relay.sqlite relay.sqlite-wal relay.sqlite-shm", '[ ! -L "$$f" ]',
    'chgrp xitcoin-bridge-relay "$$f"', 'chmod 0640 "$$f"']) assert.ok(heal.includes(part), part);
  const reconciler = await readFile(new URL("../ops/systemd/xitcoin-bridge-reconciler.service", import.meta.url), "utf8");
  assert.match(reconciler, /^SupplementaryGroups=xitcoin-bridge-relay$/m);
});

test("the commission payout runs as the Xitcoin submitter, around a stopped submitter, once a day", async () => {
  const body = await readFile(new URL("../ops/systemd/xitcoin-bridge-collect-fees-xitcoin-testnet.service", import.meta.url), "utf8");
  assert.match(body, /^ExecStart=\S+ --jitless \/opt\/xitcoin-bridge-relayer\/current\/src\/submitter-cli\.js collect-fees xitcoin \/etc\/xitcoin-bridge\/submitter-xitcoin\.json$/m);
  for (const line of ["Type=oneshot", "User=xitcoin-bridge-submitter-xitcoin", "StateDirectory=xitcoin-bridge/submitter-xitcoin",
    "LoadCredentialEncrypted=keystore-password:/etc/credstore.encrypted/xitcoin-bridge-submitter-xitcoin-keystore-password",
    "ReadWritePaths=/var/lib/xitcoin-bridge/submitter-xitcoin", "LimitCORE=0", "UMask=0077", "NoNewPrivileges=true", "ProtectSystem=strict",
    "CapabilityBoundingSet="]) {
    assert.match(body, new RegExp(`^${line}$`, "m"), line);
  }
  // Only the stop and the restart of the submitter run as root, and the restart
  // never follows a payout left unsettled.
  const privileged = body.match(/^Exec\w+=\+.*$/gm);
  assert.equal(privileged.length, 2);
  assert.match(privileged[0], /^ExecStartPre=\+.*systemctl stop xitcoin-bridge-submitter-xitcoin-testnet\.service/);
  assert.match(privileged[1], /^ExecStopPost=\+.*collect-outbound-fees\.json.*systemctl start --no-block xitcoin-bridge-submitter-xitcoin-testnet\.service/);
  assert.doesNotMatch(body, /^Environment|PRIVATE_KEY|MNEMONIC|--password|coordinator/m);
  const timer = await readFile(new URL("../ops/systemd/xitcoin-bridge-collect-fees-xitcoin-testnet.timer", import.meta.url), "utf8");
  assert.match(timer, /^OnCalendar=\*-\*-\* \d{2}:\d{2}:00 UTC$/m);
  assert.match(timer, /^Persistent=true$/m);
});
