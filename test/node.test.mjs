import test from "node:test";
import assert from "node:assert/strict";
import { connectInOrder, encodingOf, indexedInFull, waitForAcceptance } from "../src/wallet.mjs";

const OWN = "ws://node.example:17110";
const deps = (log, { ownFails = false, publicFails = [] } = {}) => ({
  seeds: ["s1", "s2", "s3"], shuffle: (xs) => xs,
  resolve: async (seed) => { log.push("resolve " + seed); return seed === "s1" ? null : `wss://${seed}.example/borsh`; },
  connect: async (url, ms) => {
    log.push(`connect ${url} ${ms}`);
    if ((url === OWN && ownFails) || publicFails.includes(url)) throw new Error("no answer");
    return { url };
  },
});

test("a configured node is the first choice", async () => {
  const log = [];
  assert.deepEqual(await connectInOrder({ configured: OWN, fallback: "resolver", ...deps(log) }), { url: OWN });
  assert.deepEqual(log, [`connect ${OWN} 4000`]);
});

test("without a fallback the configured node is the only one", async () => {
  const log = [];
  await assert.rejects(connectInOrder({ configured: OWN, ...deps(log, { ownFails: true }) }), /no answer/);
  assert.deepEqual(log, [`connect ${OWN} 15000`]);   // no public node was asked
});

test("with the resolver as fallback a public node is found when the configured one does not answer", async () => {
  const log = [];
  const rpc = await connectInOrder({ configured: OWN, fallback: "resolver", ...deps(log, { ownFails: true, publicFails: ["wss://s2.example/borsh"] }) });
  assert.deepEqual(rpc, { url: "wss://s3.example/borsh" });
  assert.deepEqual(log, [`connect ${OWN} 4000`, "resolve s1", "resolve s2", "connect wss://s2.example/borsh 6000", "resolve s3", "connect wss://s3.example/borsh 6000"]);
});

test("no configured node: the resolver, as before; and the error says what was tried", async () => {
  const log = [];
  assert.deepEqual(await connectInOrder({ ...deps(log) }), { url: "wss://s2.example/borsh" });
  await assert.rejects(connectInOrder({ configured: OWN, fallback: "resolver", ...deps([], { ownFails: true, publicFails: ["wss://s2.example/borsh", "wss://s3.example/borsh"] }) }),
    /the configured node and 2 public tried/);
});

test("encoding: from the path, else kaspad's default ports, else JSON", () => {
  assert.equal(encodingOf("wss://x.example/kaspa/mainnet/wrpc/borsh"), "borsh");
  assert.equal(encodingOf("wss://x.example/kaspa/mainnet/wrpc/json"), "json");
  assert.equal(encodingOf("ws://10.0.0.5:17110"), "borsh");
  assert.equal(encodingOf("ws://10.0.0.5:17210"), "borsh");
  assert.equal(encodingOf("ws://10.0.0.5:18110"), "json");
  assert.equal(encodingOf("ws://10.0.0.5:9000"), "json");
});

const safe = { inputs: [{}], outputs: [{}, {}] };
test("indexed in full: accepted, with every input and output there", () => {
  assert.equal(indexedInFull({ is_accepted: true, inputs: [{}], outputs: [{}, {}] }, safe), true);
  assert.equal(indexedInFull({ is_accepted: true, inputs: [], outputs: [] }, safe), false);        // "accepted", details not yet indexed
  assert.equal(indexedInFull({ is_accepted: true, inputs: [{}], outputs: [{}] }, safe), false);
  assert.equal(indexedInFull({ is_accepted: false, inputs: [{}], outputs: [{}, {}] }, safe), false);
  assert.equal(indexedInFull(null, safe), false);
});

test("the wait asks every half second and ends only when the index holds the whole payment", async () => {
  const answers = [{ status: 404 }, { is_accepted: false }, { is_accepted: true }, { is_accepted: true, inputs: [{}], outputs: [{}, {}] }];
  const asked = [], slept = [];
  let t = 0;
  await waitForAcceptance("https://index.example/", "AB".repeat(32), safe, {
    now: () => t, sleep: async (ms) => { slept.push(ms); t += ms; },
    fetchImpl: async (url) => { asked.push(url); const a = answers.shift(); return { ok: !a.status, json: async () => a }; },
  });
  assert.equal(asked.length, 4);
  assert.deepEqual(slept, [500, 500, 500]);
  assert.equal(asked[0], `https://index.example/transactions/${"ab".repeat(32)}?inputs=true&outputs=true&resolve_previous_outpoints=no`);
});

test("the wait gives up at its deadline", async () => {
  let t = 0;
  await assert.rejects(waitForAcceptance("https://index.example", "ab".repeat(32), safe, {
    timeoutMs: 2000, now: () => t, sleep: async (ms) => { t += ms; }, fetchImpl: async () => { throw new Error("down"); },
  }), /not accepted per https:\/\/index\.example within 2000ms/);
});
