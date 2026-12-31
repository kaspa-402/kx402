import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeSpendGuard, parsePeriod, readLimits } from "../src/limits.mjs";
import { withWalletLock } from "../src/lock.mjs";

const ADDRESS = "kaspatest:qqexample";
const HOUR = 3_600_000;
const T0 = Date.parse("2026-01-01T00:00:00Z");

const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kx402-limits-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const read = (vars) => readLimits((k) => vars[k]);
// A guard with a budget of 1000 sompi per 24h and a clock the test moves.
function budgetGuard(logDir) {
  const clock = { now: T0 };
  const limits = read({ KASPA_X402_BUDGET_SOMPI: "1000", KASPA_X402_BUDGET_PERIOD: "24h", KASPA_X402_DATA_DIR: logDir });
  return { clock, guard: makeSpendGuard(limits, ADDRESS, { now: () => clock.now }) };
}
// each payment its own transaction id, as real ones have (the log counts each id once)
let paid = 0;
const pay = (costSompi) => ({ costSompi, amountSompi: costSompi, txid: String(++paid).padStart(64, "a"), payTo: "kaspatest:qqseller" });

test("no variable set: no limit, and nothing is written", (t) => {
  const home = tmp(t);
  const guard = makeSpendGuard(read({ KASPA_X402_DATA_DIR: home }), ADDRESS);
  assert.equal(guard.maxFor("500"), 500n);
  assert.equal(guard.maxFor("500", "900"), 900n);
  guard.check(10n ** 18n);
  guard.record(pay(10n ** 18n));
  assert.deepEqual(fs.readdirSync(home), []);
});

test("the cap refuses an offer above it, whatever the caller allows", () => {
  const guard = makeSpendGuard(read({ KASPA_X402_MAX_PER_PAYMENT_SOMPI: "100" }), ADDRESS);
  assert.equal(guard.maxFor("100"), 100n);
  assert.throws(() => guard.maxFor("101"), /KASPA_X402_MAX_PER_PAYMENT_SOMPI is 100/);
  assert.throws(() => guard.maxFor("101", "999999"), /KASPA_X402_MAX_PER_PAYMENT_SOMPI is 100/);
});

test("the caller's maximum can lower the cap, not raise it", () => {
  const guard = makeSpendGuard(read({ KASPA_X402_MAX_PER_PAYMENT_SOMPI: "100" }), ADDRESS);
  assert.throws(() => guard.maxFor("60", "50"), /--max is 50/);
  assert.equal(guard.maxFor("40", "50"), 50n);
  assert.equal(guard.maxFor("40", "5000"), 100n);
});

test("settings that are present but wrong are errors, never 'no limit'", () => {
  assert.throws(() => read({ KASPA_X402_MAX_PER_PAYMENT_SOMPI: "1 KAS" }), /whole number of sompi/);
  assert.throws(() => read({ KASPA_X402_MAX_PER_PAYMENT_SOMPI: "-5" }), /whole number of sompi/);
  assert.throws(() => read({ KASPA_X402_BUDGET_SOMPI: "1.5", KASPA_X402_BUDGET_PERIOD: "24h" }), /whole number of sompi/);
  assert.throws(() => read({ KASPA_X402_BUDGET_SOMPI: "100" }), /must be set together/);
  assert.throws(() => read({ KASPA_X402_BUDGET_PERIOD: "24h" }), /must be set together/);
  assert.throws(() => read({ KASPA_X402_BUDGET_SOMPI: "1", KASPA_X402_BUDGET_PERIOD: "24h", KASPA_X402_DATA_DIR: "./x" }), /absolute path/);
  for (const bad of ["24", "h", "0h", "1.5h", "-1h", "24 h", "1w", "99999999999999d"]) assert.throws(() => parsePeriod(bad), /BUDGET_PERIOD/);
});

test("periods", () => {
  assert.deepEqual(["90s", "30m", "24h", "7d"].map(parsePeriod), [90_000, 1_800_000, 24 * HOUR, 168 * HOUR]);
});

test("a cap or a budget of 0 refuses every payment", (t) => {
  assert.throws(() => makeSpendGuard(read({ KASPA_X402_MAX_PER_PAYMENT_SOMPI: "0" }), ADDRESS).maxFor("1"), /is 0/);
  const limits = read({ KASPA_X402_BUDGET_SOMPI: "0", KASPA_X402_BUDGET_PERIOD: "1h", KASPA_X402_DATA_DIR: tmp(t) });
  assert.throws(() => makeSpendGuard(limits, ADDRESS).check(1n), /over budget/);
});

test("without a data directory the log does not depend on the current directory", () => {
  const limits = read({ KASPA_X402_BUDGET_SOMPI: "1", KASPA_X402_BUDGET_PERIOD: "1h" });
  assert.equal(limits.logDir, path.join(os.homedir(), ".kx402"));
});

test("the budget may be spent exactly, not exceeded", (t) => {
  const { guard } = budgetGuard(tmp(t));
  guard.record(pay(600n));
  assert.throws(() => guard.check(401n), /costs 401 sompi .* 600 of 1000 sompi .* last 24h/);
  guard.check(400n);
  guard.record(pay(400n));
  assert.throws(() => guard.record(pay(1n)), /over budget/);
});

test("the window rolls: each payment is counted for one full period", (t) => {
  const { guard, clock } = budgetGuard(tmp(t));
  guard.record(pay(600n)); // at 0h
  clock.now = T0 + 20 * HOUR;
  guard.record(pay(400n)); // at 20h
  clock.now = T0 + 24 * HOUR - 1;
  assert.throws(() => guard.check(1n), /over budget/);
  clock.now = T0 + 24 * HOUR; // the first payment is out, the second still counts
  guard.check(600n);
  assert.throws(() => guard.check(601n), /over budget/);
  clock.now = T0 + 44 * HOUR;
  guard.check(1000n);
});

test("a payment dated in the future (the clock went back) still counts", (t) => {
  const { guard, clock } = budgetGuard(tmp(t));
  guard.record(pay(1000n));
  clock.now = T0 - 100 * HOUR;
  assert.throws(() => guard.check(1n), /over budget/);
});

test("the count survives a restart, and each address has its own", (t) => {
  const dir = tmp(t);
  budgetGuard(dir).guard.record(pay(1000n));
  assert.throws(() => budgetGuard(dir).guard.check(1n), /over budget/);
  const limits = read({ KASPA_X402_BUDGET_SOMPI: "1000", KASPA_X402_BUDGET_PERIOD: "24h", KASPA_X402_DATA_DIR: dir });
  makeSpendGuard(limits, "kaspatest:qqother", { now: () => T0 }).check(1000n);
});

test("a log that cannot be understood refuses the payment", (t) => {
  const { guard } = budgetGuard(tmp(t));
  guard.record(pay(1n));
  const good = fs.readFileSync(guard.logFile, "utf8");
  for (const [bad, why] of [
    ["garbage\n", /line 2 is not a valid entry/],
    ["{}\n", /line 2/],
    ["null\n", /line 2/],
    ["\n", /line 2/],
    ['{"at":"2026-01-01T00:00:00Z","sompi":"-5"}\n', /line 2/],
    ['{"at":"2026-01-01T00:00:00Z","sompi":5}\n', /line 2/],
    ['{"at":"soon","sompi":"5"}\n', /line 2/],
    ['{"at":"2026-01-01T00:00:00Z","sompi":"5"}', /last line is incomplete/],
  ]) {
    fs.writeFileSync(guard.logFile, good + bad);
    assert.throws(() => guard.check(1n), (e) => /refusing to pay/.test(e.message) && why.test(e.message), bad);
    assert.throws(() => guard.record(pay(1n)), /refusing to pay/);
    assert.equal(fs.readFileSync(guard.logFile, "utf8"), good + bad, "the log is left as it was");
  }
});

test("a log that cannot be opened refuses the payment", (t) => {
  const dir = tmp(t);
  const { guard } = budgetGuard(dir);
  fs.mkdirSync(guard.logFile); // a directory where the log should be
  assert.throws(() => guard.check(1n), /refusing to pay: cannot use the spend log/);
  assert.throws(() => guard.record(pay(1n)), /refusing to pay/);

  const file = path.join(dir, "file");
  fs.writeFileSync(file, "");
  const under = budgetGuard(path.join(file, "sub")).guard; // the directory cannot be created
  assert.throws(() => under.check(1n), /refusing to pay/);
  assert.throws(() => under.record(pay(1n)), /refusing to pay/);
});

test("a failed write refuses the payment", (t) => {
  const { guard } = budgetGuard(tmp(t));
  t.mock.method(fs, "fsyncSync", () => { throw new Error("ENOSPC: no space left on device"); });
  assert.throws(() => guard.record(pay(1n)), /refusing to pay: cannot write the spend log .*ENOSPC/);
});

test("payments made at the same time cannot pass the budget together, under the wallet's lock", async (t) => {
  const dir = tmp(t);
  const payOnce = () => withWalletLock(ADDRESS, { dir: path.join(dir, "locks"), pollMs: 2 }, async () => {
    const { guard } = budgetGuard(dir);
    guard.check(300n);
    await new Promise((r) => setTimeout(r, 2)); // others get their turn between the check and the record
    guard.record(pay(300n));
  });
  const results = await Promise.allSettled(Array.from({ length: 8 }, payOnce));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 3);
  assert.ok(results.filter((r) => r.status === "rejected").every((r) => /over budget/.test(r.reason.message)));
});

test("a returned payment comes back to the budget only while the payment it returns still counts", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kx402-returned-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = Date.parse("2027-01-01T00:00:00Z");
  const guard = makeSpendGuard(readLimits((k) => ({ KASPA_X402_BUDGET_SOMPI: "100", KASPA_X402_BUDGET_PERIOD: "24h", KASPA_X402_DATA_DIR: dir })[k]), "kaspa:returned", { now: () => clock });
  const spentAt = guard.record({ costSompi: 60n, amountSompi: 50n, txid: "t1", payTo: "p" });
  assert.throws(() => guard.check(60n), /over budget/);
  guard.returned({ costSompi: 60n, txid: "t1", spentAt });
  guard.check(60n); // back in the budget
  // a payment from before the period, returned now, gives nothing extra
  clock += 25 * 3600_000;
  const s2 = guard.record({ costSompi: 90n, amountSompi: 80n, txid: "t2", payTo: "p" });
  guard.returned({ costSompi: 60n, txid: "t1", spentAt }); // t1 is outside the 24 h period: no effect
  assert.throws(() => guard.check(20n), /over budget/);
  guard.returned({ costSompi: 90n, txid: "t2", spentAt: s2 });
  guard.check(100n);
});
