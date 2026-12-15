import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const SCRIPT = new URL("../ops/alerte/xitchain-alerte-noeuds", import.meta.url).pathname;

test("node alert: one message at the start and one at the end, after three rounds", async () => {
  const directory = mkdtempSync(join(tmpdir(), "alerte-noeuds-"));
  const state = { age: 0, up: true, network: "chain-1", signers: ["AA", "BB"], discord: 204, sent: [], asked: [] };
  const server = createServer((request, response) => {
    if (request.url === "/hook") {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        if (state.discord === 204) state.sent.push(JSON.parse(body).content);
        response.writeHead(state.discord).end();
      });
      return;
    }
    if (!state.up) { response.writeHead(502).end(); return; }
    if (request.url === "/status") {
      response.end(JSON.stringify({ result: { node_info: { network: state.network }, sync_info: {
        latest_block_height: "100", latest_block_time: new Date(Date.now() - state.age * 1000).toISOString().replace("Z", "123456Z") } } }));
      return;
    }
    state.asked.push(request.url);
    response.end(JSON.stringify({ result: { signed_header: { commit: { signatures:
      ["AA", "BB"].map((address) => state.signers.includes(address)
        ? { block_id_flag: 2, validator_address: address } : { block_id_flag: 1, validator_address: "" }) } } } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  writeFileSync(join(directory, "url"), `${origin}/hook`);
  const env = { PATH: process.env.PATH, XITCHAIN_ALERTE_RPC: origin, XITCHAIN_ALERTE_CHAINE: "chain-1",
    XITCHAIN_ALERTE_VALIDATEURS: "AA=Atlas BB=Zenith", XITCHAIN_ALERTE_DOSSIER: join(directory, "etat"),
    XITCHAIN_ALERTE_URL_FILE: join(directory, "url"), XITCHAIN_ALERTE_DISQUE_MAX: "101", no_proxy: "127.0.0.1" };
  const run = async (times = 1) => {
    for (let i = 0; i < times; i += 1) {
      const code = await new Promise((resolve) => spawn("sh", [SCRIPT], { env }).on("close", resolve));
      assert.equal(code, 0);
    }
    return state.sent.splice(0);
  };
  try {
    assert.deepEqual(await run(3), []);
    assert.equal(state.asked[0], "/commit?height=99");

    state.signers = ["AA"];
    assert.deepEqual(await run(2), []);
    const missing = await run(3);
    assert.equal(missing.length, 1);
    assert.match(missing[0], /Zenith ne signe plus/);
    state.signers = ["AA", "BB"];
    assert.match((await run(2)).join("|"), /^[^|]*Zenith signe de nouveau[^|]*$/);

    // A single missed block is not an incident.
    state.signers = ["BB"]; await run(2); state.signers = ["AA", "BB"]; await run();
    state.signers = ["BB"]; assert.deepEqual(await run(2), []); state.signers = ["AA", "BB"]; await run();

    state.age = 600;
    assert.match((await run(4)).join("|"), /^[^|]*plus de nouveau bloc[^|]*$/);
    state.age = 0;
    assert.match((await run()).join("|"), /avancent de nouveau/);

    // A refused message is sent again at the next round.
    state.up = false; state.discord = 500;
    assert.deepEqual(await run(4), []);
    state.discord = 204;
    assert.match((await run(2)).join("|"), /^[^|]*ne répond plus[^|]*$/);
    state.up = true;
    assert.match((await run()).join("|"), /répond de nouveau/);

    state.network = "other-chain";
    assert.match((await run(3)).join("|"), /ne répond plus/);
    state.network = "chain-1"; await run();

    env.XITCHAIN_ALERTE_DISQUE_MAX = "0";
    assert.match((await run(3)).join("|"), /^[^|]*disque rempli[^|]*$/);
  } finally {
    server.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
