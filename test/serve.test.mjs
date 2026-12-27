import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { serve } from "../src/serve.mjs";

// run `serve` over the given request lines with stand-in wallet functions; → the lines it wrote, parsed
async function run(lines, deps) {
  const input = new PassThrough(), output = new PassThrough(), out = [];
  output.on("data", (d) => out.push(...String(d).split("\n").filter(Boolean).map((l) => JSON.parse(l))));
  const done = serve({ input, output, ...deps });
  for (const l of lines) input.write((typeof l === "string" ? l : JSON.stringify(l)) + "\n");
  input.end();
  await done;
  return out;
}

function wallets() {
  const state = { opened: 0, closed: 0, pings: 0 };
  return { state, open: async () => { state.opened += 1; const n = state.opened; return { n, fundingAddress: "kaspa:qqwallet", nodeUrl: "ws://node.example:17110", close: async () => { state.closed += 1; } }; } };
}

test("it says when it is ready, then answers each request under its id, in order, on one connection", async () => {
  const w = wallets(), paid = [];
  const out = await run([{ id: "a", url: "https://gw.example/exact?q=1", max: "5" }, { id: "b", url: "https://gw.example/exact?q=2" }], {
    open: w.open, ping: async () => { w.state.pings += 1; },
    pay: async (wallet, url, opts) => { paid.push([wallet.n, url, opts.maxAmountSompi]); return { status: 200, body: { result: url.slice(-1) }, txid: "t" + url.slice(-1) }; },
  });
  assert.deepEqual(out[0], { ready: true, address: "kaspa:qqwallet", node: "ws://node.example:17110" });
  assert.deepEqual(out.slice(1), [
    { id: "a", ok: true, result: { status: 200, body: { result: "1" }, txid: "t1" } },
    { id: "b", ok: true, result: { status: 200, body: { result: "2" }, txid: "t2" } },
  ]);
  assert.deepEqual(paid, [[1, "https://gw.example/exact?q=1", "5"], [1, "https://gw.example/exact?q=2", undefined]]);
  assert.deepEqual([w.state.opened, w.state.pings], [1, 2]);   // one wallet, checked before each payment
});

test("a node that has stopped answering is replaced before the next payment", async () => {
  const w = wallets(), used = [];
  let pings = 0;
  const out = await run([{ id: 1, url: "https://gw.example/a" }, { id: 2, url: "https://gw.example/b" }], {
    open: w.open, pingMs: 30,
    ping: () => (++pings === 2 ? new Promise(() => {}) : Promise.resolve()),   // the second check never answers
    pay: async (wallet) => { used.push(wallet.n); return { status: 200, body: {} }; },
  });
  assert.deepEqual(used, [1, 2]);
  assert.deepEqual(out.slice(1).map((o) => o.ok), [true, true]);
  assert.equal(w.state.closed, 2);
});

test("a failed payment is answered as an error, and the wallet is opened afresh for the next one", async () => {
  const w = wallets(), used = [];
  const out = await run([{ id: 1, url: "https://gw.example/a" }, { id: 2, url: "https://gw.example/b" }, { id: 3, url: "https://gw.example/c" }], {
    open: w.open, ping: async () => {},
    pay: async (wallet, url) => {
      used.push(wallet.n);
      if (url.endsWith("/a")) throw new Error("node hung up");
      return { status: url.endsWith("/b") ? 402 : 200, body: {} };
    },
  });
  assert.deepEqual(out[1], { id: 1, ok: false, error: "node hung up" });
  assert.deepEqual(out[2], { id: 2, ok: true, result: { status: 402, body: {} } });   // the gateway's refusal is a result, as with `pay --json`
  assert.deepEqual(used, [1, 2, 3]);                                                    // reopened after the error and after the refusal
});

test("a line that is not a request is refused without ending the session", async () => {
  const w = wallets();
  const out = await run(["not json", { id: 9 }, { id: 10, url: "https://gw.example/a" }], { open: w.open, ping: async () => {}, pay: async () => ({ status: 200, body: {} }) });
  assert.deepEqual(out.slice(1).map((o) => [o.id, o.ok]), [[null, false], [9, false], [10, true]]);
});
