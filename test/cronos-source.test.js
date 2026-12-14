import assert from "node:assert/strict";
import test from "node:test";
import { boundedCronosProviders } from "../src/cronos-source.js";

const ADDRESS = `0x${"11".repeat(20)}`, TOPIC = `0x${"22".repeat(32)}`;
const entry = (block) => ({ address: ADDRESS, topics: [TOPIC], data: "0x", blockNumber: `0x${block.toString(16)}`,
  blockHash: `0x${"33".repeat(32)}`, transactionHash: `0x${"44".repeat(32)}`, transactionIndex: "0x0", logIndex: "0x0", removed: false });

// An origin that refuses any range wider than `widest`, as too large.
function providers({ widest, blocks, refusal }) {
  const queries = [];
  const fetchImpl = async (url, options) => {
    const request = JSON.parse(options.body);
    const [filter] = request.params;
    const from = Number(filter.fromBlock), to = Number(filter.toBlock);
    queries.push([from, to]);
    if (to - from + 1 > widest) return refusal(request);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: blocks.filter((block) => block >= from && block <= to).map(entry) }),
      { status: 200, headers: { "content-type": "application/json" } });
  };
  const [provider] = boundedCronosProviders({ urls: ["https://a.example", "https://b.example"], fetchImpl });
  return { provider, queries };
}
const tooLarge = () => new Response("{}", { status: 200, headers: { "content-type": "application/json", "content-length": String(1024 ** 3) } });
const refused = (request) => new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32005, message: "too many results" } }),
  { status: 200, headers: { "content-type": "application/json" } });

test("a log range whose answer is too large is halved until it fits, in chain order and without a gap", async () => {
  const blocks = [100, 107, 108, 115, 131];
  for (const refusal of [tooLarge, refused]) {
    const { provider, queries } = providers({ widest: 8, blocks, refusal });
    const logs = await provider.getLogs({ address: ADDRESS, topics: [TOPIC], fromBlock: 100, toBlock: 131 });
    assert.deepEqual(logs.map((log) => log.blockNumber), blocks);
    const read = queries.filter(([from, to]) => to - from + 1 <= 8);
    assert.deepEqual(read, [[100, 107], [108, 115], [116, 123], [124, 131]]);
  }
});

test("a refusal of a single block, or of every range, is still an error", async () => {
  const { provider, queries } = providers({ widest: 0, blocks: [], refusal: refused });
  await assert.rejects(provider.getLogs({ address: ADDRESS, topics: [TOPIC], fromBlock: 5, toBlock: 5 }));
  assert.equal(queries.length, 1);
  await assert.rejects(provider.getLogs({ address: ADDRESS, topics: [TOPIC], fromBlock: 1, toBlock: 1_000 }));
  assert.ok(queries.length < 20);
});
