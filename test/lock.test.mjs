import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { acquireWalletLock, withWalletLock, lockPath } from "../src/lock.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "kx402-lock-"));
const A = "kaspa:qqexampleaddress";
const LOCK = fileURLToPath(new URL("../src/lock.mjs", import.meta.url));

test("the lock file is named after the wallet, not with its address", () => {
  const f = lockPath(A, "/x");
  assert.match(f, /^\/x\/wallet-[0-9a-f]{16}\.lock$/);
  assert.notEqual(f, lockPath(A + "2", "/x"));
  assert.doesNotMatch(f, /qqexample/);
});

test("a second taker waits until the first lets go", async () => {
  const dir = tmp(), order = [];
  const first = await acquireWalletLock(A, { dir });
  const second = acquireWalletLock(A, { dir, pollMs: 10 }).then((l) => { order.push("second in"); return l; });
  await new Promise((r) => setTimeout(r, 60));
  order.push("first out");
  first.release();
  (await second).release();
  assert.deepEqual(order, ["first out", "second in"]);
  assert.equal(fs.existsSync(lockPath(A, dir)), false);
});

test("waiting ends with an error that names the holder", async () => {
  const dir = tmp();
  const held = await acquireWalletLock(A, { dir, who: "the sweep" });
  await assert.rejects(acquireWalletLock(A, { dir, waitMs: 50, pollMs: 10 }), /in use by the sweep \(pid \d+\)/);
  held.release();
});

test("a lock left by a process that is gone, or an old one, is taken over", async () => {
  const dir = tmp(), file = lockPath(A, dir);
  fs.writeFileSync(file, JSON.stringify({ pid: 2 ** 22 + 12345, who: "crashed", since: Date.now() }));
  (await acquireWalletLock(A, { dir, waitMs: 500, pollMs: 10, alive: () => false })).release();
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, who: "stuck", since: Date.now() - 3_600_000 }));
  (await acquireWalletLock(A, { dir, waitMs: 500, pollMs: 10 })).release();
  assert.equal(fs.existsSync(file), false);
});

test("release removes only its own lock, and only once", async () => {
  const dir = tmp(), file = lockPath(A, dir);
  const mine = await acquireWalletLock(A, { dir });
  fs.writeFileSync(file, JSON.stringify({ pid: 1, who: "someone else", since: 1 })); // taken over meanwhile
  mine.release();
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).who, "someone else");
});

test("withWalletLock lets go when the work throws", async () => {
  const dir = tmp();
  await assert.rejects(withWalletLock(A, { dir }, async () => { throw new Error("boom"); }), /boom/);
  assert.equal(fs.existsSync(lockPath(A, dir)), false);
});

test("two separate programs never hold the wallet at the same time", async () => {
  const dir = tmp(), log = path.join(dir, "log");
  const worker = `import { withWalletLock } from ${JSON.stringify(LOCK)}; import fs from "node:fs";
    for (let i = 0; i < 8; i++) await withWalletLock(${JSON.stringify(A)}, { dir: ${JSON.stringify(dir)}, pollMs: 5 }, async () => {
      fs.appendFileSync(${JSON.stringify(log)}, "in " + process.pid + "\\n"); await new Promise((r) => setTimeout(r, 15));
      fs.appendFileSync(${JSON.stringify(log)}, "out " + process.pid + "\\n"); });`;
  await Promise.all([0, 1, 2].map(() => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ["--input-type=module", "-e", worker], { stdio: "inherit" });
    p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error("worker exit " + code))));
  })));
  const lines = fs.readFileSync(log, "utf8").trim().split("\n");
  assert.equal(lines.length, 48);
  for (let i = 0; i < lines.length; i += 2) {
    assert.match(lines[i], /^in /);
    assert.equal(lines[i + 1], lines[i].replace("in", "out"));   // nobody came in between
  }
});

test("the file name is fixed: other programs that share the lock depend on it", () => {
  assert.equal(path.basename(lockPath("kaspa:qqexampleaddress", "/x")), "wallet-6508fb196619863b.lock");
});
