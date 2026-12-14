import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { boundedRequest, endpoint } from "../src/bounded-transport.js";
import { nodeFetch } from "../src/node-fetch.js";

function serve(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

test("node fetch posts JSON and streams a bounded body", async () => {
  const server = await serve((req, res) => {
    let body = "";
    req.on("data", (part) => { body += part; });
    req.on("end", () => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ method: req.method, body, encoding: req.headers["accept-encoding"] })); });
  });
  try {
    const url = endpoint(`http://127.0.0.1:${server.address().port}/`, { allowLoopbackHttp: true });
    const text = await boundedRequest(url, { method: "POST", body: "{\"a\":1}", timeoutMs: 2_000, maxBytes: 4_096, fetchImpl: nodeFetch });
    assert.deepEqual(JSON.parse(text), { method: "POST", body: "{\"a\":1}", encoding: "identity" });
  } finally { server.close(); }
});

test("node fetch never follows a redirect", async () => {
  const server = await serve((req, res) => { res.writeHead(302, { location: "http://127.0.0.1:1/" }); res.end(); });
  try {
    const response = await nodeFetch(`http://127.0.0.1:${server.address().port}/`);
    assert.equal(response.status, 302);
    assert.equal(response.redirected, false);
  } finally { server.close(); }
});

test("node fetch stops on abort", async () => {
  const server = await serve(() => {});
  try {
    const controller = new AbortController();
    const pending = nodeFetch(`http://127.0.0.1:${server.address().port}/`, { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
  } finally { server.closeAllConnections(); server.close(); }
});

test("node fetch opens a new connection for every request", async () => {
  let connections = 0;
  const server = await serve((req, res) => { res.end("ok"); });
  server.on("connection", () => { connections += 1; });
  try {
    const url = `http://127.0.0.1:${server.address().port}/`;
    for (let i = 0; i < 3; i += 1) assert.equal(await (await nodeFetch(url)).text(), "ok");
    assert.equal(connections, 3);
  } finally { server.closeAllConnections(); server.close(); }
});
