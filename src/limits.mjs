// Spending limits set by whoever runs the wallet: a hard cap per payment, and a budget per rolling
// period counted from a local log. This is the one place where a payment is allowed or refused; the
// CLI, the MCP server and the SDK all reach it through payExact. No SDK and no network here.
//
// The budget counts what leaves the wallet: the amount paid plus the network fee. A payment is
// checked before it is signed, and written to the log before it is sent. It is taken back out only
// when the chain shows it can never go through: one of its coins spent by another transaction
// (held.mjs, for a payment a gateway held signed and did not take). A gateway saying "not charged" is
// never enough, since it could broadcast the payment later. Any doubt about the log (it cannot be
// read, written or understood) refuses the payment.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CAP = "KASPA_X402_MAX_PER_PAYMENT_SOMPI";
const BUDGET = "KASPA_X402_BUDGET_SOMPI";
const PERIOD = "KASPA_X402_BUDGET_PERIOD";
const DATA_DIR = "KASPA_X402_DATA_DIR";

const UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

function parseSompi(name, value) {
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be a whole number of sompi, got "${value}"`);
  return BigInt(value);
}

// "90s", "30m", "24h" or "7d", in milliseconds.
export function parsePeriod(value) {
  const m = /^(\d+)([smhd])$/.exec(value);
  const ms = m ? Number(m[1]) * UNIT_MS[m[2]] : 0;
  if (!Number.isSafeInteger(ms) || ms <= 0)
    throw new Error(`${PERIOD} must be a number and a unit (s, m, h or d), such as 24h, got "${value}"`);
  return ms;
}

// Read the limits with `get(name)`, which returns a setting or an empty value. A setting that is
// present but wrong is an error, never "no limit".
export function readLimits(get) {
  const cap = get(CAP), budget = get(BUDGET), period = get(PERIOD);
  const limits = {};
  if (cap) limits.maxPerPaymentSompi = parseSompi(CAP, cap);
  if (budget || period) {
    if (!budget || !period) throw new Error(`${BUDGET} and ${PERIOD} must be set together`);
    limits.budgetSompi = parseSompi(BUDGET, budget);
    limits.periodMs = parsePeriod(period);
    limits.period = period;
    // Not the current directory: the count would start again from zero in another one.
    const dir = get(DATA_DIR) || path.join(os.homedir(), ".kx402");
    if (!path.isAbsolute(dir)) throw new Error(`${DATA_DIR} must be an absolute path when ${BUDGET} is set, got "${dir}"`);
    limits.logDir = dir;
  }
  return limits;
}

// What the log's payments made after `since` add up to, counting each transaction id once: a payment rebuilt
// identically (same coins, same amount, same fee: the same id, for example after a crash) is one payment. A
// "returned" line takes its payment back once, by its id, and only while that payment counts in the period.
// Every line must be understood. Returns { total, counted }, `counted` mapping each counted id to when.
function spentSince(text, since) {
  if (text !== "" && !text.endsWith("\n")) throw new Error("the last line is incomplete");
  const payments = new Map(); // txid (or line number when a line has none) -> { sompi, at }
  const returned = new Set();
  text.split("\n").slice(0, -1).forEach((line, i) => {
    let entry;
    try { entry = JSON.parse(line); } catch { /* reported below */ }
    const at = Date.parse(entry?.returned ? entry?.spentAt : entry?.at);
    if (!Number.isFinite(at) || typeof entry.sompi !== "string" || !/^\d+$/.test(entry.sompi))
      throw new Error(`line ${i + 1} is not a valid entry`);
    if (entry.returned) { if (entry.txid) returned.add(entry.txid); return; }
    const id = entry.txid || `line:${i}`;
    if (!payments.has(id)) payments.set(id, { sompi: BigInt(entry.sompi), at: entry.at });
  });
  let total = 0n;
  const counted = new Map();
  for (const [id, p] of payments) {
    if (!(Date.parse(p.at) > since) || returned.has(id)) continue;
    total += p.sompi;
    counted.set(id, p.at);
  }
  return { total, counted };
}

// The limits as applied to one wallet. `limits` comes from readLimits; the log is kept per address.
export function makeSpendGuard(limits, address, { now = Date.now } = {}) {
  const { maxPerPaymentSompi, budgetSompi, periodMs, period, logDir } = limits;
  const hasBudget = budgetSompi !== undefined;
  const logFile = hasBudget ? path.join(logDir, `spend-${address.replace(/[^A-Za-z0-9]/g, "-")}.jsonl`) : null;

  const refuse = (what, e) => new Error(`refusing to pay: ${what} (${e instanceof Error ? e.message : e})`);

  // Open the log for writing (creating it if needed), check the budget, then let `write` add to it.
  // Open the log, check the budget for a payment costing `costSompi` (nothing more when its `txid` already
  // counts), then let `write` add to it unless that id is already counted. Returns when the id was counted.
  function withLog(costSompi, write, txid) {
    let fd, spent;
    try {
      fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
      fd = fs.openSync(logFile, "a+", 0o600);
      spent = spentSince(fs.readFileSync(logFile, "utf8"), now() - periodMs);
    } catch (e) {
      if (fd !== undefined) fs.closeSync(fd);
      throw refuse(`cannot use the spend log ${logFile}`, e);
    }
    try {
      const already = txid ? spent.counted.get(txid) : undefined;
      const extra = already ? 0n : costSompi;
      if (spent.total + extra > budgetSompi)
        throw new Error(`over budget: this payment costs ${costSompi} sompi with its fee, and ${spent.total} of ${budgetSompi} sompi are already spent in the last ${period}`);
      if (already) return already;
      if (write) {
        try { write(fd); } catch (e) { throw refuse(`cannot write the spend log ${logFile}`, e); }
      }
      return undefined;
    } finally { fs.closeSync(fd); }
  }

  return {
    logFile,
    hasBudget,

    // The most this payment may be: the caller's own maximum (the offer's amount by default), which
    // the cap can only lower. Throws when the offer is above it.
    maxFor(offerSompi, callerMaxSompi) {
      const offer = BigInt(offerSompi);
      const callerMax = callerMaxSompi ? BigInt(callerMaxSompi) : offer;
      if (offer > callerMax) throw new Error(`offer wants ${offer} sompi but --max is ${callerMax}`);
      if (maxPerPaymentSompi !== undefined && offer > maxPerPaymentSompi)
        throw new Error(`offer wants ${offer} sompi but ${CAP} is ${maxPerPaymentSompi}`);
      return maxPerPaymentSompi !== undefined && maxPerPaymentSompi < callerMax ? maxPerPaymentSompi : callerMax;
    },

    // Before signing: throws when the budget does not cover `costSompi` or the log cannot be used. `txid` (the
    // unsigned transaction's id, which signing does not change) lets a payment already counted pass again.
    check(costSompi, txid) {
      if (hasBudget) withLog(BigInt(costSompi), undefined, txid);
    },

    // Before sending: check again and count the payment. From here on it stays counted. The caller
    // holds the wallet's lock (./lock.mjs), as payExact does, so no other process pays in between.
    record({ costSompi, amountSompi, txid, payTo }) {
      if (!hasBudget) return;
      const at = new Date(now()).toISOString();
      const already = withLog(BigInt(costSompi), (fd) => {
        const entry = { at, sompi: String(costSompi), amount: String(amountSompi), txid, payTo };
        fs.writeFileSync(fd, `${JSON.stringify(entry)}\n`);
        fs.fsyncSync(fd);
      }, txid);
      return already ?? at; // the same transaction again (rebuilt identically): counted once, at its first time
    },

    // The chain shows the payment `txid` (counted at `spentAt`) can never go through: its cost comes back.
    returned({ costSompi, txid, spentAt }) {
      if (!hasBudget) return;
      let fd;
      try {
        fd = fs.openSync(logFile, "a", 0o600);
        fs.writeFileSync(fd, `${JSON.stringify({ at: new Date(now()).toISOString(), returned: true, sompi: String(costSompi), txid, spentAt })}\n`);
        fs.fsyncSync(fd);
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    },
  };
}
