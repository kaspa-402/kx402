import test from "node:test";
import assert from "node:assert/strict";
import { presentWithRetry, retryTicket } from "../src/retry.mjs";

const answers = (list, seen) => async (url, init) => { seen.push({ url, header: init.headers["PAYMENT-SIGNATURE"] }); const [status, body] = list[Math.min(seen.length - 1, list.length - 1)]; return new Response(JSON.stringify(body), { status }); };
const run = (list, seen, slept, delays = [5, 20]) => presentWithRetry({ fetchImpl: answers(list, seen), sleep: async (ms) => { slept.push(ms); }, url: "https://gw.example/exact?q=hi", headerName: "PAYMENT-SIGNATURE", header: "PAY", delays });

test("a 200 is returned at once", async () => {
  const seen = [], slept = [];
  const r = await run([[200, { result: 1 }]], seen, slept);
  assert.deepEqual([r.status, r.retries, seen.length, slept], [200, 0, 1, []]);
});

test("a retryable 502 is presented again with the SAME payment, then served", async () => {
  const seen = [], slept = [];
  const r = await run([[502, { retryable: true }], [502, { retryable: true }], [200, { result: 1 }]], seen, slept);
  assert.deepEqual([r.status, r.retries, slept], [200, 2, [5, 20]]);
  assert.deepEqual(seen.map((s) => s.header), ["PAY", "PAY", "PAY"]);
  assert.ok(seen.every((s) => s.url === "https://gw.example/exact?q=hi"));
});

test("it gives up after the last delay and returns the gateway's answer", async () => {
  const seen = [], slept = [];
  const r = await run([[502, { retryable: true, retryUntil: "2026-12-30T00:00:00Z" }]], seen, slept);
  assert.deepEqual([r.status, r.retries, seen.length], [502, 2, 3]);
  assert.deepEqual(retryTicket("https://gw.example/exact?q=hi", "PAY", r.body), { url: "https://gw.example/exact?q=hi", payment: "PAY", until: "2026-12-30T00:00:00Z" });
});

test("a failure the gateway does not call retryable is not presented again", async () => {
  for (const [status, body] of [[502, { error: "backend_unavailable" }], [402, { error: "invalid_payment_requirements" }], [503, { retryable: true }], [500, "oops"]]) {
    const seen = [], slept = [];
    const r = await run([[status, body]], seen, slept);
    assert.deepEqual([r.status, seen.length, slept.length], [status, 1, 0]);
    assert.equal(retryTicket("u", "PAY", status === 503 ? {} : r.body), null);
  }
});

test("no retries when asked for none", async () => {
  const seen = [], slept = [];
  const r = await run([[502, { retryable: true }]], seen, slept, []);
  assert.deepEqual([r.status, r.retries, seen.length], [502, 0, 1]);
});
