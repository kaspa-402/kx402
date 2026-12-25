import test from "node:test";
import assert from "node:assert/strict";
import { selectFundingUtxos, fundingReport, feeForInputs, outpointKey, MAX_FUNDING_INPUTS } from "../src/funding.mjs";

const coin = (n, amount) => ({ outpoint: { txid: n.toString(16).padStart(64, "0"), index: 0 }, amount: String(amount) });
const amounts = (coins) => coins.map((c) => Number(c.amount));

test("one coin when one covers the amount: the largest", () => {
  const picked = selectFundingUtxos([coin(1, 50), coin(2, 900), coin(3, 300)], 200n);
  assert.deepEqual(amounts(picked), [900]);
});

test("several coins, largest first, when none covers it alone", () => {
  const picked = selectFundingUtxos([coin(1, 50), coin(2, 90), coin(3, 30), coin(4, 70)], 200n);
  assert.deepEqual(amounts(picked), [90, 70, 50]);
});

test("stops as soon as the amount is reached exactly", () => {
  assert.deepEqual(amounts(selectFundingUtxos([coin(1, 100), coin(2, 100), coin(3, 100)], 200n)), [100, 100]);
});

test("coins already spent in this session are never picked", () => {
  const coins = [coin(1, 500), coin(2, 120), coin(3, 100)];
  const spent = new Set([outpointKey(coins[0].outpoint)]);
  assert.deepEqual(amounts(selectFundingUtxos(coins, 200n, spent)), [120, 100]);
});

test("refuses when the wallet holds too little", () => {
  assert.throws(() => selectFundingUtxos([coin(1, 50), coin(2, 60)], 200n), /cannot fund 200 sompi: 110 sompi usable in 2 coin/);
  assert.throws(() => selectFundingUtxos([], 1n), /0 sompi usable in 0 coin/);
});

test("refuses when it would take more coins than allowed", () => {
  const coins = Array.from({ length: 10 }, (_, i) => coin(i + 1, 10));
  assert.throws(() => selectFundingUtxos(coins, 60n, undefined, 5), /more than 5 coins .*consolidate/);
  assert.equal(selectFundingUtxos(coins, 50n, undefined, 5).length, 5);
});

test("the default limit is 50 coins", () => {
  assert.equal(MAX_FUNDING_INPUTS, 50);
  const coins = Array.from({ length: 60 }, (_, i) => coin(i + 1, 10));
  assert.equal(selectFundingUtxos(coins, 500n).length, 50);
  assert.throws(() => selectFundingUtxos(coins, 501n), /more than 50 coins/);
});

test("amounts beyond 2^53 are compared exactly", () => {
  const picked = selectFundingUtxos([coin(1, "9007199254740993"), coin(2, "9007199254740992")], 1n);
  assert.equal(picked[0].amount, "9007199254740993");
});

test("fundingReport lists spent coins and change, not the payment", () => {
  const mine = "0000" + "20" + "aa".repeat(32) + "ac", theirs = "0000" + "20" + "bb".repeat(32) + "ac";
  const tx = {
    id: "f".repeat(64),
    inputs: [
      { transactionId: "1".repeat(64), index: 1, utxo: { amount: "60", scriptPublicKey: mine } },
      { transactionId: "2".repeat(64), index: 0, utxo: { amount: "50", scriptPublicKey: mine } },
    ],
    outputs: [{ value: "80", scriptPublicKey: theirs }, { value: "28", scriptPublicKey: mine }],
  };
  assert.deepEqual(fundingReport(tx, mine), {
    spent: [{ txid: "1".repeat(64), index: 1, amount: "60" }, { txid: "2".repeat(64), index: 0, amount: "50" }],
    change: [{ txid: "f".repeat(64), index: 1, amount: "28" }],
  });
});

test("fundingReport: no change output, payment to the wallet's own address, foreign inputs", () => {
  const mine = "0000" + "20" + "aa".repeat(32) + "ac", other = "0000" + "20" + "cc".repeat(32) + "ac";
  const tx = {
    id: "e".repeat(64),
    inputs: [
      { transactionId: "3".repeat(64), index: 0, utxo: { amount: "10", scriptPublicKey: other } },
      { transactionId: "4".repeat(64), index: 2, utxo: { amount: "90", scriptPublicKey: mine } },
    ],
    outputs: [{ value: "80", scriptPublicKey: mine }],
  };
  assert.deepEqual(fundingReport(tx, mine), { spent: [{ txid: "4".repeat(64), index: 2, amount: "90" }], change: [] });
});

test("fee: the default up to 13 coins, then by mass at the network minimum plus 10 %", () => {
  const base = 2_000_000n;
  assert.equal(feeForInputs(1, base), base);
  assert.equal(feeForInputs(13, base), base);
  assert.equal(feeForInputs(14, base), 110n * (1_500n + 1_200n * 14n));
  assert.equal(feeForInputs(50, base), 6_765_000n);
  // always above 100 sompi per gram of a mass measured on mainnet (6 coins, 2 outputs: 8,022 grams)
  assert.ok(feeForInputs(6, 0n) > 100n * 8_022n);
});

test("the amount to reach may grow with the number of coins", () => {
  const coins = Array.from({ length: 6 }, (_, i) => coin(i + 1, 100));
  // 250 for the payment plus 20 per coin: three coins give 300 < 310, four give 400 >= 330
  assert.equal(selectFundingUtxos(coins, (n) => 250n + 20n * BigInt(n)).length, 4);
  assert.throws(() => selectFundingUtxos(coins, (n) => 550n + 20n * BigInt(n)), /cannot fund/);
});
