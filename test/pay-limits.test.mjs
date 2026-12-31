// The limits as payExact applies them: the real payment code, with a stand-in for the WASM SDK, the
// node and the gateway.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { schnorr } from "@noble/curves/secp256k1.js";
import * as H from "../src/core.mjs";
import { makeSpendGuard, readLimits } from "../src/limits.mjs";
import { lockDir, lockPath } from "../src/lock.mjs";
import { payExact } from "../src/wallet.mjs";

const NETWORK = "kaspa:testnet-10";
const PRICE = 20_000_000n, FEE = 2_000_000n, COST = PRICE + FEE;
const URL_ = "https://seller.example/exact";

const spkOf = (address) => ({ version: 0, script: `20${crypto.createHash("sha256").update(address).digest("hex")}ac` });
const spkHex = (spk) => `0000${spk.script}`;
const MINE = "kaspatest:mine", SELLER = "kaspatest:seller";

function setup(t, vars = {}, { coins = 1, minimumFee = 0n, submit = async () => {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kx402-pay-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  process.env.KASPA_X402_LOCK_DIR = path.join(dir, "locks");
  t.after(() => { delete process.env.KASPA_X402_LOCK_DIR; });
  const seen = { signed: 0, submitted: 0, presented: 0 };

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
    createInputSignature: () => { seen.signed += 1; return "00"; },
    calculateTransactionFee: () => minimumFee || FEE,
  };
  const rpc = {
    getUtxosByAddresses: async () => ({
      entries: Array.from({ length: coins }, (_, i) => ({ outpoint: { transactionId: String(i + 1).padStart(64, "0"), index: 0 }, amount: 1_000_000_000n, scriptPublicKey: spkOf(MINE) })),
    }),
    submitTransaction: async () => { seen.submitted += 1; await submit(); },
  };
  const offer = {
    x402Version: 2,
    resource: { url: URL_ },
    accepts: [{
      scheme: "exact", network: NETWORK, amount: String(PRICE), asset: "KAS", payTo: SELLER, maxTimeoutSeconds: 60,
      extra: { binding: "kaspa-exact-v2", profile: "standard-native", finality: "accepted", transactionEncoding: "kaspa-sdk-safe-json-v2.0.0", payToScriptPublicKey: spkHex(spkOf(SELLER)) },
    }],
  };
  t.mock.method(globalThis, "fetch", async (_url, init = {}) => {
    if (init.headers) { seen.presented += 1; return new Response('{"ok":true}', { status: 200 }); }
    return new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(offer)).toString("base64") } });
  });

  const key = "11".repeat(32);
  const spendGuard = makeSpendGuard(readLimits((k) => ({ KASPA_X402_DATA_DIR: dir, ...vars })[k]), MINE);
  const spentOutpoints = new Set();
  const wallet = {
    sdk, rpc, H, network: NETWORK, networkId: "testnet-10", fundingAddress: MINE, broadcast: false,
    addressCodec: { scriptPublicKeyForAddress: (a) => spkHex(spkOf(a)) },
    signer: H.makeSigner({ schnorr, dataDir: dir }),
    spendGuard, spentOutpoints,
    fundingProvider: H.makeFundingProvider({
      rpc, sdk, network: NETWORK, networkId: "testnet-10", fundingPrivateKey: key, fundingPrivateKeyHex: key,
      fundingAddress: MINE, schnorr, spentOutpoints, checkSpend: spendGuard.check,
    }),
  };
  const log = () => (fs.existsSync(spendGuard.logFile) ? fs.readFileSync(spendGuard.logFile, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : []);
  return { wallet, seen, log, dir };
}
const budget = (sompi) => ({ KASPA_X402_BUDGET_SOMPI: String(sompi), KASPA_X402_BUDGET_PERIOD: "24h" });

test("no limit set: pays, and writes no log", async (t) => {
  const { wallet, seen, dir } = setup(t);
  const r = await payExact(wallet, URL_);
  assert.equal(r.status, 200);
  assert.equal(seen.presented, 1);
  assert.deepEqual(fs.readdirSync(dir), ["locks"]); // the wallet lock's directory, no spend log
});

test("an offer above the cap is refused before anything is signed, even with a higher max", async (t) => {
  const { wallet, seen } = setup(t, { KASPA_X402_MAX_PER_PAYMENT_SOMPI: String(PRICE - 1n) });
  await assert.rejects(payExact(wallet, URL_, { maxAmountSompi: "999999999" }), /KASPA_X402_MAX_PER_PAYMENT_SOMPI/);
  assert.deepEqual(seen, { signed: 0, submitted: 0, presented: 0 });
});

test("the budget counts the amount and the network fee", async (t) => {
  const { wallet, log } = setup(t, budget(COST));
  await payExact(wallet, URL_);
  const [entry] = log();
  assert.equal(entry.sompi, String(COST));
  assert.equal(entry.amount, String(PRICE));
  assert.equal(entry.payTo, SELLER);
});

test("a budget that covers the amount but not the fee refuses, before signing", async (t) => {
  const { wallet, seen, log } = setup(t, budget(COST - 1n));
  await assert.rejects(payExact(wallet, URL_), /over budget/);
  assert.deepEqual(seen, { signed: 0, submitted: 0, presented: 0 });
  assert.deepEqual(log(), []);
});

test("a fee raised to the network minimum is checked and counted as raised", async (t) => {
  const raised = 3_300_000n; // the minimum plus 10 %
  const ok = setup(t, budget(PRICE + raised), { minimumFee: 3_000_000n });
  await payExact(ok.wallet, URL_);
  assert.equal(ok.log()[0].sompi, String(PRICE + raised));
  t.mock.restoreAll();
  const low = setup(t, budget(PRICE + raised - 1n), { minimumFee: 3_000_000n });
  await assert.rejects(payExact(low.wallet, URL_), /over budget/);
  assert.equal(low.seen.presented, 0);
});

test("a looping payer stops at the budget", async (t) => {
  const { wallet, seen, log } = setup(t, budget(3n * COST), { coins: 10 });
  for (let i = 0; i < 3; i++) await payExact(wallet, URL_);
  await assert.rejects(payExact(wallet, URL_), /over budget/);
  assert.equal(seen.presented, 3);
  assert.equal(log().length, 3);
});

test("the payment is in the log before it is broadcast, and stays there when the outcome is unknown", async (t) => {
  let atBroadcast;
  const { wallet, seen, log } = setup(t, budget(COST), { coins: 2, submit: async () => { atBroadcast = log().length; throw new Error("connection lost"); } });
  wallet.broadcast = true;
  await assert.rejects(payExact(wallet, URL_), /connection lost/);
  assert.equal(atBroadcast, 1);
  assert.equal(log().length, 1);
  await assert.rejects(payExact(wallet, URL_), /over budget/);
  assert.equal(seen.submitted, 1);
});

test("the payment stays counted when the gateway does not answer", async (t) => {
  const { wallet, log } = setup(t, budget(COST));
  const offerFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init = {}) => { if (init.headers) throw new Error("socket hang up"); return offerFetch(url, init); });
  await assert.rejects(payExact(wallet, URL_), /socket hang up/);
  assert.equal(log().length, 1);
});

test("an unreadable log refuses before signing", async (t) => {
  const { wallet, seen } = setup(t, budget(10n * COST));
  fs.writeFileSync(wallet.spendGuard.logFile, "not a log\n");
  await assert.rejects(payExact(wallet, URL_), /refusing to pay/);
  assert.deepEqual(seen, { signed: 0, submitted: 0, presented: 0 });
});

test("a payment refused after signing is not sent, and gives its coins back", async (t) => {
  const { wallet, seen } = setup(t, budget(10n * COST));
  t.mock.method(fs, "fsyncSync", () => { throw new Error("ENOSPC"); });
  await assert.rejects(payExact(wallet, URL_), /cannot write the spend log/);
  assert.equal(seen.presented, 0);
  assert.equal(wallet.spentOutpoints.size, 0);
});

test("payments started at the same time wait for the wallet's lock and stop at the budget", async (t) => {
  const { wallet, seen, log } = setup(t, budget(2n * COST), { coins: 10 });
  const results = await Promise.allSettled(Array.from({ length: 4 }, () => payExact(wallet, URL_)));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 2);
  assert.ok(results.filter((r) => r.status === "rejected").every((r) => /over budget/.test(r.reason.message)));
  assert.equal(seen.presented, 2);
  assert.equal(log().length, 2);
});

test("a wallet lock left by a killed process does not stop a wallet with a budget", async (t) => {
  const { wallet, log } = setup(t, budget(COST));
  const gone = spawnSync(process.execPath, ["-e", ""]).pid; // a process that has ended
  fs.mkdirSync(lockDir(), { recursive: true });
  fs.writeFileSync(lockPath(MINE), JSON.stringify({ pid: gone, who: "kx402 pay", since: Date.now() }));
  await payExact(wallet, URL_);
  assert.equal(log().length, 1);
});

test("--dry with a budget: the payment's details, nothing signed, nothing counted", async (t) => {
  const { wallet, seen, log } = setup(t, budget(COST));
  const r = await payExact(wallet, URL_, { dry: true });
  assert.equal(seen.signed, 0);
  assert.equal(r.safe, undefined);
  assert.deepEqual(
    { signed: r.signed, amount: r.amount, fee: r.fee, payTo: r.payTo, spent: r.spent.map((c) => c.amount), change: r.change.map((c) => c.amount) },
    { signed: false, amount: String(PRICE), fee: String(FEE), payTo: SELLER, spent: ["1000000000"], change: [String(1_000_000_000n - COST)] },
  );
  assert.deepEqual(log(), []);
  await payExact(wallet, URL_); // the same coin is still free, and the budget still whole
  assert.equal(log().length, 1);
});

test("--dry is held to the budget and to the cap", async (t) => {
  await assert.rejects(payExact(setup(t, budget(COST - 1n)).wallet, URL_, { dry: true }), /over budget/);
  t.mock.restoreAll();
  await assert.rejects(payExact(setup(t, { KASPA_X402_MAX_PER_PAYMENT_SOMPI: "1" }).wallet, URL_, { dry: true }), /KASPA_X402_MAX_PER_PAYMENT_SOMPI/);
});

test("--dry without a budget still returns the signed transaction", async (t) => {
  const { wallet, seen } = setup(t);
  const r = await payExact(wallet, URL_, { dry: true });
  assert.equal(seen.signed, 1);
  assert.equal(r.txid, r.safe.id);
});
