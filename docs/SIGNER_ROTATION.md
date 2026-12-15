# Replacing a bridge signer

The same three signer keys approve both sides of the bridge: Xitcoin
attestations and Cronos vault releases. Replacing a signer (a lost, retired or
suspected key) therefore changes two rule sets that must stay identical:

| Side | Action | Approved by | Takes effect |
| --- | --- | --- | --- |
| Xitcoin | `update_route_config` with the new signers (`xitcoind tx bridge update-route`) | two current signers, `xitcoin-bridge-control-v2/<chain-id>` domain | in the block that includes it, between `not_before_unix` and `expires_unix`; the signer set version increases by one |
| Cronos vault | `rotateSigners`, then `executeSignerRotation` | two current signers, EIP-712 `Control` with `ROTATE_SIGNERS` | after `limitIncreaseDelay` (one hour on the testnet vault, seven days on mainnet); the signer set version increases by one |

`src/signer-rotation-cli.js` prepares, signs and checks both approvals. It never
sends a transaction and never prints key material.

Two stolen keys are not a rotation: [pause first](BRIDGE_PAUSE.md) (guardian), then rotate or use
the recovery path described in the contracts repository (`docs/BRIDGE_VAULT.md`).
Recovery covers the loss of two keys.

## 1. New key

On the host that will run the new signer, create its encrypted keystore and
keystore password as for any signer
([encrypted signer credentials](OPERATIONS.md#encrypted-signer-credentials)).
Only its address leaves the host. Do not start the service yet.

## 2. Plan

From an operations host, with two independent origins for each chain:

```sh
XITCOIN_BRIDGE_NETWORK=testnet node src/signer-rotation-cli.js prepare \
  --new 0xKEPT_1,0xKEPT_2,0xNEW \
  --vault 0xVAULT \
  --xitcoin-rest https://api-a.example --xitcoin-rest https://api-b.example \
  --cronos-rpc https://rpc-a.example --cronos-rpc https://rpc-b.example \
  > plan.json
```

`prepare` refuses when the origins disagree, when the chain and the vault do
not hold the same signers, or when a rotation is already queued. The summary
on standard error lists the removed and added signers, the nonces and the
validity windows:

- the vault approval expires after `--approval-hours` (default 24);
- the chain update becomes valid when the vault rotation can execute at the
  earliest and stays valid for `--chain-window-hours` (default 72) more.

The plan holds no digest. Whoever signs or checks recomputes them.

## 3. Approvals

Copy `plan.json` to two current signer hosts. On each, run the command as the
signer's service identity, inside its encrypted systemd credential (`N` is the
signer number):

```sh
sudo systemd-run --quiet --wait --pipe --collect \
  -p User=xitcoin-bridge-signer-N -p Group=xitcoin-bridge-signer-N -p UMask=0077 -p LimitCORE=0 \
  -p LoadCredentialEncrypted=keystore-password:/etc/credstore.encrypted/xitcoin-bridge-signer-N-keystore-password \
  -p WorkingDirectory=/opt/xitcoin-bridge-relayer/current \
  -E XITCOIN_BRIDGE_NETWORK=testnet \
  /opt/xitcoin-bridge-node/24.19.0/bin/node --jitless src/signer-rotation-cli.js sign /path/plan.json /etc/xitcoin-bridge/signer-N.json \
  > approval-N.json
```

The command refuses a plan for another network, route or vault, and a key that
is not a current signer. It shows what is approved before signing. The
approval file holds the signer address and two signatures, nothing secret.

## 4. Assemble

```sh
node src/signer-rotation-cli.js assemble plan.json approval-1.json approval-2.json > rotation.json
```

`assemble` checks that both approvals come from distinct current signers and
match every field of the plan, then prints:

- `cronos.queue`: calldata of `rotateSigners` for `cronos.to` (the vault);
- `cronos.execute`: calldata of `executeSignerRotation`;
- `xitcoin.args`: the arguments of `xitcoind`, to complete with `--from`,
  `--chain-id`, `--node` and fees.

## 5. Queue on the vault

Send `cronos.queue` to the vault from any funded account (not a submitter: its
nonces belong to its ledger). `check` then reports `vault_queued_waiting`.
The guardian or the recovery admin can still cancel during the delay.

```sh
node src/signer-rotation-cli.js check plan.json --xitcoin-rest ... --cronos-rpc ...
```

## 6. Switch

When `check` reports `vault_queued_ready`:

1. Wait until no transfer is in flight, then stop the coordinator and both
   submitters.
2. Send `cronos.execute` to the vault, then the Xitcoin `update-route`
   transaction. `check` must report `done`, with the same signer set version
   on both sides.
3. Update every pinned value: in the coordinator config, `authorizedSigners`,
   `signers` (the endpoint of the new signer) and `policy.signerSetVersion`; in
   both submitter manifests, `authorizedSigners` and `signerSetVersion`.
4. Start the new signer, then the coordinator and the submitters.
5. Stop and disable the removed signer, then destroy its keystore and
   credential.

Approvals collected under the previous set and not sent yet expire and are
approved again by the new set
([operations](OPERATIONS.md#signer-transport)); the queue continues.

If the switch cannot finish, the side already rotated stays rotated: complete
the other side before restarting anything. A plan whose chain window has
expired is prepared again; the vault keeps its queued rotation for 14 days
after it becomes executable.
