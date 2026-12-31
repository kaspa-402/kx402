// Payments a gateway held signed and did not take (pay after the report). A signed transaction stays
// valid for as long as its coins are unspent, whoever holds it, so after any outcome where the coins are
// still the wallet's, they are written here. The next payment spends them first (funding.mjs), or, after
// HOLD_MS with no next payment, the wallet sends them to itself (at the next start if it was not running).
// Either way the old payment can then never go through.
//
// An entry leaves the file when the chain shows one of its coins spent:
//   by another transaction  the old payment can never go through: its cost comes back to the budget;
//   by the held one         the gateway took it after all: it stays counted.
// Coins still unspent, or a chain that cannot tell, keep the entry. A gateway's word is never enough.
import fs from "node:fs";
import path from "node:path";

export const HOLD_MS = 15 * 60_000;

// One file per wallet address in the data directory, 0600.
export function heldStore(dataDir, address) {
  const file = path.join(path.resolve(dataDir), `held-${address.replace(/[^A-Za-z0-9]/g, "-")}.json`);
  const read = () => {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      if (e.code === "ENOENT") return [];
      throw new Error(`cannot read ${file}: ${e.message}`);
    }
  };
  const write = (entries) => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(entries, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  return {
    file,
    list: read,
    add(entry) {
      const entries = read().filter((e) => e.txid !== entry.txid);
      entries.push(entry);
      write(entries);
    },
    remove(txid) {
      write(read().filter((e) => e.txid !== txid));
    },
    // the coins the next payment should spend first
    outpoints: () => read().flatMap((e) => e.outpoints),
  };
}

// What the chain shows for one held payment: "taken" (accepted, or its coin spent by it), "ended" (a coin
// spent by another transaction), "held" (coins unspent) or "unknown".
export async function heldState(entry, { chainApiBase, unspentKeys, fetchImpl = fetch }) {
  try {
    const base = chainApiBase.replace(/\/+$/, "");
    const tx = await fetchImpl(`${base}/transactions/${entry.txid}?inputs=false&outputs=false`, { signal: AbortSignal.timeout(8000) });
    if (tx.ok && (await tx.json()).is_accepted) return "taken";
    if (!tx.ok && tx.status !== 404) return "unknown";
    const unspent = await unspentKeys();
    const gone = entry.outpoints.filter((o) => !unspent.has(o));
    if (gone.length === 0) return "held";
    const r = await fetchImpl(
      `${base}/addresses/${encodeURIComponent(entry.payer)}/full-transactions?limit=50&offset=0&resolve_previous_outpoints=no`,
      { signal: AbortSignal.timeout(8000) },
    );
    if (!r.ok) return "unknown";
    for (const t of await r.json()) {
      if (!t.is_accepted) continue;
      const spends = (t.inputs ?? []).some((i) => gone.includes(`${String(i.previous_outpoint_hash).toLowerCase()}:${Number(i.previous_outpoint_index)}`));
      if (spends) return String(t.transaction_id).toLowerCase() === entry.txid ? "taken" : "ended";
    }
    return "unknown"; // a coin is gone and the chain does not name the transaction yet
  } catch {
    return "unknown";
  }
}

// Check every held payment; with `sendBack`, send the coins of those held longer than HOLD_MS to the
// wallet itself. Returns what happened to each, for the caller to report.
export async function maintainHeld(wallet, { sendBack = true, now = Date.now, log = () => {} } = {}) {
  const store = wallet.held;
  const unspentKeys = async () =>
    new Set((await wallet.H.getAddressUtxos(wallet.rpc, wallet.fundingAddress)).map((u) => `${u.outpoint.txid.toLowerCase()}:${u.outpoint.index}`));
  const report = [];
  for (const entry of store.list()) {
    const state = await heldState(entry, { chainApiBase: wallet.chainApiBase, unspentKeys });
    if (state === "taken") {
      store.remove(entry.txid);
      report.push({ txid: entry.txid, state: "taken: the gateway took the payment; it stays counted" });
    } else if (state === "ended") {
      store.remove(entry.txid);
      if (entry.costSompi) wallet.spendGuard.returned({ costSompi: entry.costSompi, txid: entry.txid, spentAt: entry.spentAt });
      report.push({ txid: entry.txid, state: `ended: a coin was spent by another transaction, so the old payment can never go through${wallet.spendGuard.hasBudget ? "; its cost is back in the budget" : ""}` });
    } else if (state === "held" && sendBack && now() - Date.parse(entry.at) >= HOLD_MS) {
      const tx = await wallet.fundingProvider.selfSend(entry.outpoints);
      if (tx) {
        await wallet.rpc.submitTransaction({ transaction: tx });
        log(`sent the coins of held payment ${entry.txid} back to the wallet in ${String(tx.id)}`);
        report.push({ txid: entry.txid, state: `sent back in ${String(tx.id)}; it ends once that is accepted` });
      }
    } else report.push({ txid: entry.txid, state });
  }
  return report;
}
