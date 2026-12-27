// One spender at a time per wallet. A payment picks a coin, spends it and gets a change coin back; a second
// spender that picks its coin in between (another kx402, a sweep of the same wallet, a test by hand) builds a
// transaction that conflicts with the first. Every spender of a wallet takes this lock from before it reads the
// wallet's coins until its own transaction is accepted.
//
// The lock is a file, so that separate programs can share it: `wallet-<sha256(address), 16 hex>.lock` in
// KASPA_X402_LOCK_DIR (default ~/.kx402/locks), created exclusively, holding {"pid","who","since"}. A lock whose
// process is gone, or that is older than `staleMs`, is taken over. Any program that writes the same file the same
// way takes part.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

export const lockDir = (env = process.env) => env.KASPA_X402_LOCK_DIR || path.join(os.homedir(), ".kx402", "locks");
export const lockPath = (address, dir = lockDir()) =>
  path.join(dir, `wallet-${createHash("sha256").update(String(address)).digest("hex").slice(0, 16)}.lock`);

const processAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
const read = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
const sameHolder = (a, b) => !!a && !!b && a.pid === b.pid && a.since === b.since;

// Is the lock at `file` left over? `holder` is what was read from it (null: unreadable, e.g. half-written).
function stale(file, holder, { staleMs, now, alive }) {
  if (holder) return !alive(holder.pid) || now() - holder.since > staleMs;
  try { return now() - fs.statSync(file).mtimeMs > 5_000; } catch { return false; } // unreadable for 5 s: its writer died
}

// Take a stale lock away: move it aside (only one mover wins), and put it back if it turned out to be a fresh one
// that another waiter created in between.
function removeStale(file, holder) {
  const aside = `${file}.stale.${process.pid}.${Math.random().toString(36).slice(2)}`;
  try { fs.renameSync(file, aside); } catch { return; }
  const moved = read(aside);
  if (holder ? sameHolder(moved, holder) : moved === null) { try { fs.unlinkSync(aside); } catch { /* gone */ } return; }
  try { fs.linkSync(aside, file); } catch { /* a newer lock is already there */ }
  try { fs.unlinkSync(aside); } catch { /* gone */ }
}

// → { file, release() }. Waits up to `waitMs` for the current holder, then throws naming it.
export async function acquireWalletLock(address, opts = {}) {
  const { dir = lockDir(), who = "kx402", waitMs = 120_000, staleMs = 600_000, pollMs = 200, now = Date.now, alive = processAlive,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = opts;
  const file = lockPath(address, dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const deadline = now() + waitMs;
  for (;;) {
    const mine = { pid: process.pid, who, since: now() };
    try {
      const fd = fs.openSync(file, "wx", 0o600);
      try { fs.writeSync(fd, JSON.stringify(mine)); } finally { fs.closeSync(fd); }
      let released = false;
      return { file, release() { if (released) return; released = true; if (sameHolder(read(file), mine)) { try { fs.unlinkSync(file); } catch { /* gone */ } } } };
    } catch (e) { if (e.code !== "EEXIST") throw e; }
    const holder = read(file);
    if (stale(file, holder, { staleMs, now, alive })) { removeStale(file, holder); continue; }
    if (now() >= deadline) throw new Error(`the wallet is in use by ${holder?.who ?? "another program"} (pid ${holder?.pid ?? "?"}); gave up after ${Math.round(waitMs / 1000)} s`);
    await sleep(pollMs);
  }
}

// Run `fn` holding the wallet's lock.
export async function withWalletLock(address, opts, fn) {
  const lock = await acquireWalletLock(address, opts);
  try { return await fn(); } finally { lock.release(); }
}
