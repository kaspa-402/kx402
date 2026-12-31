// Pay after the report: payExact against a gateway that offers x-pay-after-report, with the real payment
// code and stand-ins for the WASM SDK, the node, the chain API and the gateway.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { schnorr } from "@noble/curves/secp256k1.js";
import * as H from "../src/core.mjs";
import { makeSpendGuard, readLimits } from "../src/limits.mjs";
import { heldStore, maintainHeld, HOLD_MS } from "../src/held.mjs";
import { lockPath } from "../src/lock.mjs";
import { payExact } from "../src/wallet.mjs";
import { serve } from "../src/serve.mjs";
import { PassThrough } from "node:stream";

const NETWORK = "kaspa:testnet-10";
const PRICE = 20_000_000n, FEE = 2_000_000n, COST = PRICE + FEE;
const URL_ = "https://reserve.example/exact";
const CHAIN = "https://api.example";
const spkOf = (address) => ({ version: 0, script: `20${crypto.createHash("sha256").update(address).digest("hex")}ac` });
const spkHex = (spk) => `0000${spk.script}`;
const MINE = "kaspatest:mine", SELLER = "kaspatest:seller";
const coinId = (i) => String(i + 1).padStart(64, "0");

// gateway(n, payment): the gateway's answer to the n-th presentation ({ status, body }). chain: what the chain API
// shows ({ accepted: Set of txids, spenders: Map outpoint -> txid }).
function setup(t, { coins = 2, vars = {}, header = true, gateway = () => ({ status: 200, body: { ok: true, result: { r: 1 } } }) } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kx402-payafter-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  process.env.KASPA_X402_LOCK_DIR = path.join(dir, "locks");
  t.after(() => { delete process.env.KASPA_X402_LOCK_DIR; delete process.env.KASPA_X402_PAY_AFTER; });
  const seen = { submitted: [], presented: [], lockHeldWhilePresenting: [] };
  const chain = { accepted: new Set(), spenders: new Map(), unspent: new Set(Array.from({ length: coins }, (_, i) => `${coinId(i)}:0`)) };

  class Transaction {
    constructor(shape) {
      Object.assign(this, shape);
      // as the real SDK: the id does not cover the signatures, so signing leaves it unchanged
      const unsignedShape = { ...shape, inputs: shape.inputs.map(({ signatureScript, ...rest }) => rest) };
      this.id = crypto.createHash("sha256").update(JSON.stringify(unsignedShape, (_, v) => (typeof v === "bigint" ? String(v) : v))).digest("hex");
    }
    serializeToSafeJSON() {
      return JSON.stringify({
        id: this.id,
        inputs: this.inputs.map((i) => ({ ...i.previousOutpoint, utxo: { amount: String(i.utxo.amount), scriptPublicKey: spkHex(i.utxo.scriptPublicKey) } })),
        outputs: this.outputs.map((o) => ({ value: String(o.value), scriptPublicKey: spkHex(o.scriptPublicKey) })),
      });
    }
    static deserializeFromSafeJSON(json) { return JSON.parse(json); }
  }
  const sdk = {
    Transaction,
    ScriptPublicKey: class { constructor(version, script) { Object.assign(this, { version, script }); } },
    SighashType: { All: 0 },
    payToAddressScript: spkOf,
    createInputSignature: () => "00",
    calculateTransactionFee: () => FEE,
  };
  const rpc = {
    getUtxosByAddresses: async () => ({
      entries: [...chain.unspent].map((k) => ({ outpoint: { transactionId: k.split(":")[0], index: 0 }, amount: 1_000_000_000n, scriptPublicKey: spkOf(MINE) })),
    }),
    submitTransaction: async ({ transaction }) => { seen.submitted.push(transaction); },
  };
  const offer = {
    x402Version: 2, resource: { url: URL_ },
    accepts: [{
      scheme: "exact", network: NETWORK, amount: String(PRICE), asset: "KAS", payTo: SELLER, maxTimeoutSeconds: 300,
      extra: { binding: "kaspa-exact-v2", profile: "standard-native", finality: "accepted", transactionEncoding: "kaspa-sdk-safe-json-v2.0.0", payToScriptPublicKey: spkHex(spkOf(SELLER)) },
    }],
  };
  let wallet;
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith(CHAIN)) {
      const m = u.match(/\/transactions\/([0-9a-f]{64})/);
      if (m) return chain.accepted.has(m[1]) ? Response.json({ is_accepted: true, transaction_id: m[1] }) : new Response("{}", { status: 404 });
      if (u.includes("/full-transactions"))
        return Response.json([...chain.spenders].map(([o, txid]) => ({ transaction_id: txid, is_accepted: true, inputs: [{ previous_outpoint_hash: o.split(":")[0], previous_outpoint_index: o.split(":")[1] }] })));
      return new Response("{}", { status: 404 });
    }
    if (init.headers) {
      const payment = JSON.parse(Buffer.from(init.headers["PAYMENT-SIGNATURE"] ?? init.headers["payment-signature"], "base64").toString("utf8"));
      seen.presented.push(payment);
      seen.lockHeldWhilePresenting.push(fs.existsSync(lockPath(MINE)));
      seen.heldWhilePresenting = (seen.heldWhilePresenting ?? []).concat([heldStore(dir, MINE).list().map((e) => e.charged)]);
      const a = await gateway(seen.presented.length, payment, chain);
      return new Response(JSON.stringify(a.body), { status: a.status });
    }
    return new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(offer)).toString("base64"), ...(header ? { "x-pay-after-report": "1" } : {}) } });
  });

  const key = "11".repeat(32);
  const spendGuard = makeSpendGuard(readLimits((k) => ({ KASPA_X402_DATA_DIR: dir, ...vars })[k]), MINE);
  const spentOutpoints = new Set();
  const held = heldStore(dir, MINE);
  wallet = {
    sdk, rpc, H, network: NETWORK, networkId: "testnet-10", fundingAddress: MINE, broadcast: true, chainApiBase: CHAIN, acceptPollMs: 1,
    addressCodec: { scriptPublicKeyForAddress: (a) => spkHex(spkOf(a)) },
    signer: H.makeSigner({ schnorr, dataDir: dir }),
    spendGuard, spentOutpoints, held,
    payAfterWaits: { inUseMs: 1, collectMs: 1, collectTries: 3, unknownPollMs: 1, unknownForMs: 5, acceptForMs: 5 },
    fundingProvider: H.makeFundingProvider({
      rpc, sdk, network: NETWORK, networkId: "testnet-10", fundingPrivateKey: key, fundingPrivateKeyHex: key,
      fundingAddress: MINE, schnorr, spentOutpoints, checkSpend: spendGuard.check, preferredOutpoints: () => held.outpoints(),
    }),
  };
  const log = () => (spendGuard.logFile && fs.existsSync(spendGuard.logFile) ? fs.readFileSync(spendGuard.logFile, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : []);
  const inputsOf = (payment) => JSON.parse(payment.payload.transaction).inputs.map((i) => `${i.transactionId}:${i.index}`);
  return { wallet, seen, chain, log, inputsOf, dir };
}
const budget = (sompi) => ({ KASPA_X402_BUDGET_SOMPI: String(sompi), KASPA_X402_BUDGET_PERIOD: "24h" });
const notCharged = () => ({ status: 502, body: { ok: false, error: "backend_unavailable", charged: false } });

test("served: kx402 broadcasts nothing, holds the wallet's lock while presenting, and keeps nothing held", async (t) => {
  const { wallet, seen } = setup(t);
  const r = await payExact(wallet, URL_);
  assert.equal(r.status, 200);
  assert.equal(r.payAfter, true);
  assert.equal(seen.submitted.length, 0);
  assert.deepEqual(seen.lockHeldWhilePresenting, [true]);
  assert.deepEqual(seen.heldWhilePresenting, [["presenting"]]); // written before it left, removed once served
  assert.deepEqual(wallet.held.list(), []);
});

test("kx402 stops while waiting for the gateway: the next start finds the payment held and sends its coins back after 15 minutes", async (t) => {
  let release;
  const hang = new Promise((r) => (release = r));
  const { wallet, seen, dir } = setup(t, { gateway: () => hang });
  // the gateway never answers this process; the process "dies" here (the promise is left unresolved)
  const stranded = payExact(wallet, URL_);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(seen.presented.length, 1);
  // a fresh start reads the same data directory
  const again = heldStore(dir, MINE);
  const [entry] = again.list();
  assert.equal(entry.charged, "presenting");
  assert.equal(entry.txid, JSON.parse(seen.presented[0].payload.transaction).id);
  const restarted = { ...wallet, held: again };
  const early = await maintainHeld(restarted, { now: () => Date.parse(entry.at) + 60_000 });
  assert.equal(early[0].state, "held");
  assert.equal(seen.submitted.length, 0);
  const late = await maintainHeld(restarted, { now: () => Date.parse(entry.at) + HOLD_MS + 1 });
  assert.match(late[0].state, /^sent back/);
  assert.equal(seen.submitted.length, 1);
  release({ status: 502, body: { ok: false, charged: false } }); // let the stranded call end so the test can finish
  await stranded.catch(() => undefined);
});

test("not charged: the coins are held, and the next payment spends them first", async (t) => {
  let n = 0;
  const { wallet, seen, inputsOf } = setup(t, { gateway: () => (++n === 1 ? notCharged() : { status: 200, body: { ok: true, result: {} } }) });
  const first = await payExact(wallet, URL_);
  assert.equal(first.held, true);
  const [entry] = wallet.held.list();
  assert.deepEqual(entry.outpoints, inputsOf(seen.presented[0]));
  assert.equal(entry.charged, false);
  const second = await payExact(wallet, URL_);
  assert.equal(second.status, 200);
  assert.ok(inputsOf(seen.presented[1]).includes(entry.outpoints[0]), "the next payment spends the held coin");
});

test("the gateway's 'not charged' never returns the amount to the budget; the chain naming another spender does", async (t) => {
  let n = 0;
  const { wallet, chain, log } = setup(t, { coins: 4, vars: budget(COST * 3n), gateway: () => (++n === 1 ? notCharged() : { status: 200, body: { ok: true, result: {} } }) });
  await payExact(wallet, URL_);
  const [entry] = wallet.held.list();
  // the gateway said not charged: still counted
  await maintainHeld(wallet, { sendBack: false });
  assert.equal(wallet.held.list().length, 1);
  assert.equal(log().filter((l) => l.returned).length, 0);
  // the coin is spent by another transaction (the next payment): the old payment can never go through
  chain.unspent.delete(entry.outpoints[0]);
  chain.spenders.set(entry.outpoints[0], "e".repeat(64));
  const report = await maintainHeld(wallet, { sendBack: false });
  assert.match(report[0].state, /^ended/);
  assert.deepEqual(wallet.held.list(), []);
  const lines = log();
  assert.equal(lines.filter((l) => l.returned).length, 1);
  // three payments fit the budget again: two more go through
  await payExact(wallet, URL_);
  await payExact(wallet, URL_);
});

test("the held payment itself went through after all: it leaves the list and stays counted", async (t) => {
  const { wallet, chain, log } = setup(t, { vars: budget(COST * 2n), gateway: notCharged });
  await payExact(wallet, URL_);
  const [entry] = wallet.held.list();
  chain.unspent.delete(entry.outpoints[0]);
  chain.spenders.set(entry.outpoints[0], entry.txid);
  const report = await maintainHeld(wallet, { sendBack: false });
  assert.match(report[0].state, /^taken/);
  assert.equal(log().filter((l) => l.returned).length, 0);
});

test("a coin gone with no transaction named: still held, nothing returned", async (t) => {
  const { wallet, chain, log } = setup(t, { vars: budget(COST * 2n), gateway: notCharged });
  await payExact(wallet, URL_);
  const [entry] = wallet.held.list();
  chain.unspent.delete(entry.outpoints[0]);
  const report = await maintainHeld(wallet, { sendBack: false });
  assert.equal(report[0].state, "unknown");
  assert.equal(wallet.held.list().length, 1);
  assert.equal(log().filter((l) => l.returned).length, 0);
});

test("outcome unknown, then the chain shows it accepted: the same payment collects the report", async (t) => {
  let n = 0;
  const { wallet, seen, chain } = setup(t, {
    gateway: (i, p) => {
      n = i;
      if (i === 1) { chain.accepted.add(JSON.parse(p.payload.transaction).id); return { status: 503, body: { ok: false, charged: "unknown" } }; }
      return { status: 200, body: { ok: true, result: { r: 1 }, collected: true } };
    },
  });
  const r = await payExact(wallet, URL_);
  assert.equal(r.status, 200);
  assert.equal(n, 2);
  assert.equal(seen.presented[0].payload.transaction, seen.presented[1].payload.transaction);
  assert.deepEqual(wallet.held.list(), []);
});

test("outcome unknown and the chain never shows it: held", async (t) => {
  const { wallet } = setup(t, { gateway: () => ({ status: 503, body: { ok: false, charged: "unknown" } }) });
  const r = await payExact(wallet, URL_);
  assert.equal(r.held, true);
  assert.equal(wallet.held.list()[0].charged, "unknown");
});

test("no answer at all (network error) is treated as unknown", async (t) => {
  const { wallet } = setup(t, { gateway: () => { throw new Error("connection reset"); } });
  const r = await payExact(wallet, URL_);
  assert.equal(r.held, true);
});

test("charged but not handed over: presented again to collect", async (t) => {
  const { wallet, seen } = setup(t, { gateway: (i) => (i === 1 ? { status: 503, body: { ok: false, charged: true, collect: "again" } } : { status: 200, body: { ok: true, result: {}, collected: true } }) });
  const r = await payExact(wallet, URL_);
  assert.equal(r.status, 200);
  assert.equal(seen.presented.length, 2);
});

test("payment in use: presented once more", async (t) => {
  const { wallet, seen } = setup(t, { gateway: (i) => (i === 1 ? { status: 409, body: { ok: false, error: "payment_in_use", charged: "unknown" } } : { status: 200, body: { ok: true, result: {} } }) });
  const r = await payExact(wallet, URL_);
  assert.equal(r.status, 200);
  assert.equal(seen.presented.length, 2);
});

test("no header, or KASPA_X402_PAY_AFTER=off: today's flow (pay-after not used, nothing held)", async (t) => {
  for (const variant of ["no header", "off"]) {
    const { wallet, seen } = setup(t, { header: variant !== "no header", gateway: notCharged });
    if (variant === "off") process.env.KASPA_X402_PAY_AFTER = "off";
    wallet.broadcast = false; // today's flow as the other payment tests run it (a broadcast waits on the real chain)
    const r = await payExact(wallet, URL_);
    assert.notEqual(r.payAfter, true, variant);
    assert.equal(r.held, undefined, variant);
    assert.deepEqual(wallet.held.list(), [], variant);
    assert.equal(seen.presented.length, 1, variant);
    delete process.env.KASPA_X402_PAY_AFTER;
  }
});

test(`held longer than ${HOLD_MS / 60_000} minutes with the coins unspent: sent back to the wallet`, async (t) => {
  const { wallet, seen } = setup(t, { gateway: notCharged });
  await payExact(wallet, URL_);
  const [entry] = wallet.held.list();
  const report = await maintainHeld(wallet, { now: () => Date.parse(entry.at) + HOLD_MS + 1 });
  assert.equal(seen.submitted.length, 1);
  const tx = seen.submitted[0];
  assert.deepEqual(tx.inputs.map((i) => `${i.previousOutpoint.transactionId}:${i.previousOutpoint.index}`), entry.outpoints);
  assert.equal(tx.outputs.length, 1);
  assert.match(report[0].state, /^sent back/);
  // not before
  const early = setup(t, { gateway: notCharged });
  await payExact(early.wallet, URL_);
  await maintainHeld(early.wallet, { now: () => Date.now() });
  assert.equal(early.seen.submitted.length, 0);
});

test("kx402 serve runs the held upkeep between requests", async () => {
  const input = new PassThrough(), output = new PassThrough();
  let upkeeps = 0;
  const done = serve({ input, output, open: async () => ({ fundingAddress: MINE, close: async () => {} }), pay: async () => ({ status: 200 }), ping: async () => {}, upkeep: async () => { upkeeps += 1; }, upkeepMs: 5 });
  await new Promise((r) => setTimeout(r, 40));
  input.end();
  await done;
  assert.ok(upkeeps >= 2);
});

test("a budget that fits one payment: crash, identical retry and served count the transaction once", async (t) => {
  let release;
  const hang = new Promise((r) => (release = r));
  let n = 0;
  const first = setup(t, { coins: 3, vars: budget(COST), gateway: () => (++n === 1 ? hang : { status: 200, body: { ok: true, result: {} } }) });
  // 1. the process dies while the gateway has the payment
  const stranded = payExact(first.wallet, URL_);
  await new Promise((r) => setTimeout(r, 50));
  const [entry] = heldStore(first.dir, MINE).list();
  assert.equal(first.log().length, 1);
  // the dead process's lock: a real restart finds it stale (its process is gone) and takes it over
  fs.rmSync(lockPath(MINE), { force: true, recursive: true });
  // 2. restart: the retry spends the held coin first, rebuilds the same transaction, and is served
  const restarted = { ...first.wallet, held: heldStore(first.dir, MINE), spentOutpoints: new Set() };
  restarted.fundingProvider = H.makeFundingProvider({
    rpc: first.wallet.rpc, sdk: first.wallet.sdk, network: NETWORK, networkId: "testnet-10", fundingPrivateKey: "11".repeat(32), fundingPrivateKeyHex: "11".repeat(32),
    fundingAddress: MINE, schnorr, spentOutpoints: restarted.spentOutpoints, checkSpend: restarted.spendGuard.check, preferredOutpoints: () => restarted.held.outpoints(),
  });
  const retry = await payExact(restarted, URL_);
  assert.equal(retry.status, 200);
  assert.equal(retry.txid, entry.txid); // the same transaction
  assert.equal(first.log().filter((l) => !l.returned).length, 1); // counted once
  assert.deepEqual(restarted.held.list(), []);
  // 3. the budget fits one payment, and that one is counted: a new, different payment is refused before signing
  await assert.rejects(payExact(restarted, URL_), /over budget/);
  release({ status: 200, body: { ok: true, result: {} } });
  await stranded.catch(() => undefined);
});

test("an amount returned twice for the same transaction comes back once", async (t) => {
  const { wallet, log } = setup(t, { vars: budget(COST * 2n) });
  const spentAt = wallet.spendGuard.record({ costSompi: COST, amountSompi: PRICE, txid: "f".repeat(64), payTo: SELLER });
  wallet.spendGuard.returned({ costSompi: COST, txid: "f".repeat(64), spentAt });
  wallet.spendGuard.returned({ costSompi: COST, txid: "f".repeat(64), spentAt });
  wallet.spendGuard.record({ costSompi: COST, amountSompi: PRICE, txid: "e".repeat(64), payTo: SELLER });
  // two returns of one payment did not make room for a third payment
  assert.throws(() => wallet.spendGuard.check(COST * 2n, "d".repeat(64)), /over budget/);
  wallet.spendGuard.check(COST, "d".repeat(64));
  assert.equal(log().filter((l) => l.returned).length, 2);
});
