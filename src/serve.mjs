// `kx402 serve`: one wallet and one node connection kept open, paying one request after another.
//
// A caller that pays often (a router, an agent) starts this once instead of starting kx402 for every payment:
// loading the SDK, finding a node and connecting take longer than the payment itself. It speaks JSON lines:
//
//   kx402 → caller   {"ready":true,"address":"kaspa:…","node":"wss://…"}            once, when the wallet is open
//   caller → kx402   {"id":"<any>","url":"https://…","max":"<sompi>"}                one payment
//   kx402 → caller   {"id":"<same>","ok":true,"result":{…}}                          what `kx402 pay --json` prints
//                    {"id":"<same>","ok":false,"error":"…"}                          nothing usable came back
//
// Payments run one at a time, in the order received. Before each one the connection is checked and, when the node
// has stopped answering, opened again (the configured node first, then the fallback: wallet.mjs connectNode). After
// a payment that failed the wallet is reopened too: what it remembers about its coins may no longer be true.
// Closing stdin ends it.
import readline from "node:readline";

const within = (promise, ms, what) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}: no answer in ${ms / 1000} s`)), ms); })])
    .finally(() => clearTimeout(timer));
};

// deps: { open() → wallet, pay(wallet, url, { maxAmountSompi }) → result, ping(wallet) → Promise,
//         upkeep(wallet) → Promise (optional: the held payments' upkeep, run every upkeepMs between requests) }
export async function serve({ input, output, open, pay, ping, pingMs = 2_500, upkeep, upkeepMs = 60_000 }) {
  const say = (o) => output.write(JSON.stringify(o) + "\n");
  let wallet = null;
  const drop = async () => { const w = wallet; wallet = null; if (w) await w.close().catch(() => undefined); };
  const ready = async () => {
    if (wallet) { try { await within(ping(wallet), pingMs, "node"); return wallet; } catch { await drop(); } }
    wallet = await open();
    return wallet;
  };
  await ready();
  say({ ready: true, address: wallet.fundingAddress, node: wallet.nodeUrl ?? null });
  // between requests only: a payment and the upkeep never run at once
  let busy = false;
  const timer = upkeep
    ? setInterval(async () => {
        if (busy || !wallet) return;
        busy = true;
        try { await upkeep(wallet); } catch { /* reported by the upkeep; tried again next time */ } finally { busy = false; }
      }, upkeepMs)
    : null;
  timer?.unref?.();
  for await (const line of readline.createInterface({ input })) {
    if (!line.trim()) continue;
    let req;
    try { req = JSON.parse(line); } catch { say({ id: null, ok: false, error: "not a JSON line" }); continue; }
    if (typeof req?.url !== "string") { say({ id: req?.id ?? null, ok: false, error: 'a request is {"id","url","max"}' }); continue; }
    while (busy) await new Promise((r) => setTimeout(r, 50));
    busy = true;
    try {
      const w = await ready();
      const result = await pay(w, req.url, { maxAmountSompi: req.max });
      say({ id: req.id ?? null, ok: true, result });
      if (!(result.status >= 200 && result.status < 300)) await drop();
    } catch (e) {
      await drop();
      say({ id: req.id ?? null, ok: false, error: e instanceof Error ? e.message : String(e) });
    } finally { busy = false; }
  }
  if (timer) clearInterval(timer);
  await drop();
}
