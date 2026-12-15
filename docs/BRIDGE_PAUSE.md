# Pausing and reopening the bridge

The bridge closes and opens on two sides that do not know about each other:

| Side | Pause | Reopen |
| --- | --- | --- |
| Xitcoin | `pause-route` with the guardian's signature, valid for 24 hours at most | `resume-route` with two current signers; the guardian cannot reopen the route |
| Cronos vault | `pause`, sent by the guardian | `unpause`, sent by the guardian, at once; or `resume` approved by two current signers, then `executeResume` after `limitIncreaseDelay` (one hour on the testnet vault, seven days on mainnet) |

`src/bridge-pause-cli.js` prepares, signs and checks every approval. It never
sends a transaction and never prints key material. The guardian's key is used
on its own machine, from its encrypted keystore.

In the commands below, `LIVE` stands for two independent origins of each chain:

```sh
--vault 0xVAULT \
--xitcoin-rest https://api-a.example --xitcoin-rest https://api-b.example \
--cronos-rpc https://rpc-a.example --cronos-rpc https://rpc-b.example
```

and `XITCOIN_BRIDGE_NETWORK` selects `testnet` (default) or `mainnet`.

## Where it stands

```sh
node src/bridge-pause-cli.js status LIVE
```

`bridge` is `open`, `partly_closed` or `closed`. A route that is not `enabled`
stays closed whatever its pause: enabling it is an `update_route_config`.

## Pause

1. Prepare, from any machine:

   ```sh
   node src/bridge-pause-cli.js prepare-pause LIVE > plan.json
   ```

   If the origins of one side do not answer, pause the other alone with
   `--side xitcoin` or `--side cronos`; only that side's origins are needed.

2. Sign, on the guardian's machine, without network:

   ```sh
   node src/bridge-pause-cli.js sign-guardian plan.json keystore.json keystore-password > approval-guardian.json
   ```

   Both files must belong to the current user with mode `0600`.

3. Assemble and send, from any machine:

   ```sh
   node src/bridge-pause-cli.js assemble plan.json approval-guardian.json > pause.json
   ```

   - `cronos.rawTransaction` is the guardian's signed transaction: broadcast it
     as is (`eth_sendRawTransaction`). The guardian's account pays its fee, so
     it must always hold some CRO.
   - `xitcoin.args` are the arguments of `xitcoind`, to complete with `--from`
     (any funded account), `--chain-id`, `--node` and fees.

4. `status` must report `closed`.

Transfers in flight are kept: the submitters wait on `route_paused` and
continue after the reopening. Nothing needs to be stopped.

## Reopen

Reopen only when the cause of the pause is known and dealt with.

1. Prepare:

   ```sh
   node src/bridge-pause-cli.js prepare-resume --vault-by guardian LIVE > plan.json
   ```

   `--vault-by signers` reopens the vault without the guardian, after the
   vault's delay; the chain approval then becomes valid when that delay ends.

2. Two current signers approve, each on its host, as for a
   [signer replacement](SIGNER_ROTATION.md#3-approvals), with this command:

   ```sh
   src/bridge-pause-cli.js sign /path/plan.json /etc/xitcoin-bridge/signer-N.json
   ```

   With `--vault-by guardian`, the guardian also signs the plan with
   `sign-guardian` as above. A plan that only concerns the vault needs the
   guardian alone.

3. `assemble plan.json approval-*.json` prints what to send. For a vault
   reopened by the signers, send `cronos.queue` to `cronos.to`, wait until
   `status` reports the queued resume `ready`, then send `cronos.execute`,
   both from any funded account except a submitter. The guardian and the
   recovery admin can cancel during the delay.

4. `status` must report `open`. Check one small transfer in each direction.

An approval binds the exact route configuration, the next control nonce and
its validity window. If another control action is applied first, prepare again.
