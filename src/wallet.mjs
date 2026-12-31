// kx402 wallet SDK — the reusable Kaspa x402 payer.
//
// Speaks the x402 v2 exact (standard-native) flow: discover a 402 offer, pay it on-chain, and return
// the paid result. This is the shared engine behind the CLI (bin/kx402) and the MCP server (src/mcp.mjs).
// It is a thin, general layer over the *proven* payment core in ./core.mjs (the same adapters that
// settled real testnet-10 and mainnet payments) — reused, not reimplemented.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fundingReport, outpointKey } from "./funding.mjs";
import { makeSpendGuard, readLimits } from "./limits.mjs";
import { resourceUrl } from "./url.mjs";
import { acquireWalletLock } from "./lock.mjs";
import { heldStore, maintainHeld } from "./held.mjs";

import {
  encodePaymentSignatureHeader,
  decodePaymentResponseHeader,
  readKaspaSettlementExtension,
} from "@kaspa-x402/core";
import {
  DirectModeClient,
  MemoryChannelStore,
  PAYMENT_REQUIRED_HEADER,
  PAYMENT_RESPONSE_HEADER,
  PAYMENT_SIGNATURE_HEADER,
} from "@kaspa-x402/client";

// A gateway that takes the payment only after its report says so on its offer; kx402 then presents the
// payment unbroadcast and lets the gateway broadcast it once the report exists. KASPA_X402_PAY_AFTER=off
// keeps today's flow (broadcast first) everywhere.
export const PAY_AFTER_HEADER = "x-pay-after-report";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOMPI = 100_000_000n;

export const kas = (s) => (Number(BigInt(s)) / Number(SOMPI)).toFixed(8).replace(/0+$/, "").replace(/\.$/, "");
export const resourceLabel = (r) => (typeof r === "string" ? r : r?.url || r?.resource || r?.name || null);

const NETWORK_ID = { "kaspa:mainnet": "mainnet", "kaspa:testnet-10": "testnet-10" };
const CHAIN_API_BASE = {
  "kaspa:mainnet": "https://api.kaspa.org",
  "kaspa:testnet-10": "https://api-tn10.kaspa.org",
};

// ---- config ---------------------------------------------------------------
export function loadEnvFile(file) {
  if (!file) return {};
  const out = {};
  for (const line of fs.readFileSync(path.resolve(file), "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !line.trimStart().startsWith("#")) out[m[1]] = m[2];
  }
  return out;
}

// Build a wallet config from env + an optional env file + explicit overrides (overrides win).
export function resolveWalletConfig({ wasm, rpc, rpcFallback, wallet, network, dataDir, configFile } = {}) {
  const fileEnv = loadEnvFile(configFile);
  const pick = (k, d = "") => process.env[k] || fileEnv[k] || d;
  return {
    sdkPath: wasm || pick("KASPA_X402_KASPA_WASM_MODULE"),
    rpcUrl: rpc || pick("KASPA_X402_RPC_URL"),
    // "resolver": when the configured node cannot be used, find a public one. Unset: the configured node or nothing.
    rpcFallback: rpcFallback || pick("KASPA_X402_RPC_FALLBACK"),
    acceptPollMs: Number(pick("KASPA_X402_ACCEPT_POLL_MS", "500")),
    fundingWallet: wallet || pick("KASPA_X402_FUNDING_WALLET"),
    network: network || pick("KASPA_X402_NETWORK", "kaspa:testnet-10"),
    dataDir: dataDir || pick("KASPA_X402_DATA_DIR", path.join(process.cwd(), ".kx402")),
    limits: readLimits(pick), // from the environment or the config file only: no flag changes them
  };
}

// ---- node resolution ------------------------------------------------------
// The public PNN mainnet nodes expose borsh wRPC. Resolve one via the resolver's HTTP API
// (`<seed>/v2/kaspa/<network>/tls/wrpc/borsh` -> {url}) — the same seed list the WASM Resolver uses.
const RESOLVER_SEEDS = [
  "eric.kaspa.stream", "maxim.kaspa.stream", "sean.kaspa.stream", "troy.kaspa.stream",
  "jake.kaspa.green", "mark.kaspa.green", "noah.kaspa.blue", "ryan.kaspa.blue", "john.kaspa.red", "mike.kaspa.red",
];
async function resolveNodeUrl(seed, networkId) {
  try {
    const r = await fetch(`https://${seed}/v2/kaspa/${networkId}/tls/wrpc/borsh`, { signal: AbortSignal.timeout(3000) }); // a seed that answers does so in well under a second
    if (r.ok) { const j = await r.json().catch(() => ({})); if (j?.url) return j.url; }
  } catch { /* the caller tries the next seed */ }
  return null;
}

// Connect to `url` and check the node is usable. A node can accept the socket and then never
// answer, and the SDK's own connect timeout does not always fire, so the whole attempt is raced
// against a hard timeout.
// Which wRPC encoding a node address speaks: said in its path (…/borsh, …/json), else told from kaspad's default
// ports (borsh on 17110 / 17210, JSON on 18110 / 18210), else JSON.
export function encodingOf(url) {
  if (/\/borsh(\b|$)/.test(url)) return "borsh";
  if (/\/json(\b|$)/.test(url)) return "json";
  let port = "";
  try { port = new URL(url).port; } catch { /* not a URL: the SDK will say so */ }
  return port === "17110" || port === "17210" ? "borsh" : "json";
}

async function connectUsable(sdk, url, networkId, timeoutMs) {
  const encoding = encodingOf(url) === "borsh" ? sdk.Encoding.Borsh : sdk.Encoding.SerdeJson;
  const rpc = new sdk.RpcClient({ url, encoding, networkId });
  let timer;
  try {
    await Promise.race([
      (async () => {
        await rpc.connect({ timeoutDuration: timeoutMs, retries: 0 });
        const info = await rpc.getServerInfo();
        if (!info.isSynced) throw new Error("node reports unsynced");
        if (!info.hasUtxoIndex) throw new Error("node has no UTXO index");
      })(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`node did not answer within ${timeoutMs / 1000}s`)), timeoutMs + 2000); }),
    ]);
    rpc.nodeUrl = url;
    return rpc;
  } catch (e) {
    rpc.disconnect().catch(() => undefined);
    throw e;
  } finally { clearTimeout(timer); }
}

// Which node to use. A configured node comes first. Without `fallback` it is the only one: a wallet pointed at its
// owner's node does not quietly talk to a public one. With fallback "resolver", or with no configured node, public
// nodes are resolved one seed at a time, in random order, until one connects and is usable (at most
// MAX_NODE_ATTEMPTS nodes are tried).
//   deps: { connect(url, timeoutMs) → rpc, resolve(seed) → url | null, seeds }
const MAX_NODE_ATTEMPTS = 4;
export async function connectInOrder({ configured, fallback, connect, resolve, seeds, shuffle = (xs) => [...xs].sort(() => Math.random() - 0.5) }) {
  let last = "no resolver answered";
  if (configured) {
    const resolverNext = fallback === "resolver";
    try { return await connect(configured, resolverNext ? 4_000 : 15_000); }
    catch (e) {
      if (!resolverNext) throw e;
      last = `configured node: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  let attempts = 0;
  for (const seed of shuffle(seeds)) {
    const url = await resolve(seed);
    if (!url) continue;
    try { return await connect(url, 6_000); }
    catch (e) { last = e instanceof Error ? e.message : String(e); }
    if (++attempts >= MAX_NODE_ATTEMPTS) break;
  }
  throw new Error(`could not connect to a usable wRPC node (${configured ? "the configured node and " : ""}${attempts} public tried; last: ${last})`);
}

function connectNode(sdk, networkId, rpcUrl, fallback) {
  return connectInOrder({
    configured: rpcUrl, fallback, seeds: RESOLVER_SEEDS,
    connect: (url, timeoutMs) => connectUsable(sdk, url, networkId, timeoutMs),
    resolve: (seed) => resolveNodeUrl(seed, networkId),
  });
}

// Has the indexer the whole transaction, as the gateway will read it? The gateway compares the indexed transaction
// with the one presented, inputs and outputs included; an index that already says "accepted" and does not yet hold
// them makes it refuse a payment that is on the chain.
export function indexedInFull(chain, safe) {
  return chain?.is_accepted === true
    && (chain.inputs || []).length === (safe.inputs || []).length
    && (chain.outputs || []).length === (safe.outputs || []).length;
}

// Wait until the payment is accepted, and indexed in full, per the SAME REST indexer the gateway verifies against
// (api.kaspa.org) — not the node — so we never present before the indexer has caught up. The indexer shows a
// payment a few seconds after it was sent; it is asked every `pollMs`.
export async function waitForAcceptance(apiBase, txid, safe, { timeoutMs = 150_000, pollMs = 500, fetchImpl = fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now } = {}) {
  const want = txid.toLowerCase();
  const url = `${apiBase.replace(/\/+$/, "")}/transactions/${want}?inputs=true&outputs=true&resolve_previous_outpoints=no`;
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    try {
      const r = await fetchImpl(url, { signal: AbortSignal.timeout(8000) });
      if (r.ok) { const j = await r.json().catch(() => ({})); if (indexedInFull(j, safe)) return; }
    } catch { /* transient — retry */ }
    await sleep(pollMs);
  }
  throw new Error(`payment tx ${txid} not accepted per ${apiBase} within ${timeoutMs}ms`);
}

// DIAG: replicate the gateway's assertChainTransactionMatchesSafe check client-side, print mismatches.
async function diagCompare(apiBase, txid, safe) {
  const norm = (s) => { const l = String(s).toLowerCase(); return l.startsWith("0000") ? l : "0000" + l; };
  const r = await fetch(`${apiBase.replace(/\/+$/, "")}/transactions/${txid.toLowerCase()}?inputs=true&outputs=true&resolve_previous_outpoints=no`);
  if (!r.ok) { console.error(`DIAG: chain fetch ${r.status}`); return; }
  const c = await r.json();
  const m = [];
  if (c.transaction_id?.toLowerCase() !== safe.id) m.push(`id`);
  if (c.version !== undefined && c.version !== safe.version) m.push(`version ${c.version}!=${safe.version}`);
  if (c.payload != null && String(c.payload).toLowerCase() !== (safe.payload ?? "")) m.push(`payload`);
  if ((c.inputs || []).length !== safe.inputs.length) m.push(`inputs.len ${(c.inputs||[]).length}!=${safe.inputs.length}`);
  (safe.inputs || []).forEach((si, i) => {
    const ci = (c.inputs || [])[i] || {};
    if (ci.previous_outpoint_hash?.toLowerCase() !== si.transactionId) m.push(`in${i}.outpoint`);
    if (Number(ci.previous_outpoint_index) !== si.index) m.push(`in${i}.index`);
    if (typeof ci.signature_script === "string" && ci.signature_script.toLowerCase() !== si.signatureScript) m.push(`in${i}.sigScript`);
    if (ci.sig_op_count !== undefined && Number(ci.sig_op_count) !== si.sigOpCount) m.push(`in${i}.sigOp ${ci.sig_op_count}!=${si.sigOpCount}`);
    if (si.computeBudget !== undefined && ci.compute_budget !== undefined && ci.compute_budget !== si.computeBudget) m.push(`in${i}.compute ${ci.compute_budget}!=${si.computeBudget}`);
  });
  (safe.outputs || []).forEach((so, i) => {
    const co = (c.outputs || []).find((o) => o.index === i) || (c.outputs || [])[i] || {};
    if (String(co.amount) !== so.value) m.push(`out${i}.amount ${co.amount}!=${so.value}`);
    if (typeof co.script_public_key === "string" && norm(co.script_public_key) !== so.scriptPublicKey) m.push(`out${i}.script`);
  });
  console.error("DIAG match-check:", m.length ? "MISMATCH -> " + m.join(", ") : "all fields match (issue is downstream of assertChainTransactionMatchesSafe)");
}

// ---- wallet ---------------------------------------------------------------
// Open a funded wallet against a Kaspa node. cfg = { sdkPath, fundingWallet, network, rpcUrl?, dataDir?, chainApiBase?, limits? }.
// Without `limits` (see ./limits.mjs) they are read from the environment.
export async function openWallet(cfg) {
  for (const [k, label] of [["sdkPath", "KASPA_X402_KASPA_WASM_MODULE"],
                            ["fundingWallet", "KASPA_X402_FUNDING_WALLET"]]) {
    if (!cfg[k]) throw new Error(`missing ${label}`);
  }
  const networkId = NETWORK_ID[cfg.network];
  if (!networkId) throw new Error(`unsupported network ${cfg.network}`);
  // The proven adapters in ./core.mjs read a few settings from module-level config built from
  // process.env at import time — so set env first, then dynamic-import the core.
  process.env.KASPA_X402_KASPA_WASM_MODULE = cfg.sdkPath;
  process.env.KASPA_X402_FUNDING_WALLET = cfg.fundingWallet;
  const savedArgv = process.argv;
  process.argv = process.argv.slice(0, 2); // neutralize argv so the core's option parser ignores caller flags
  const H = await import(pathToFileURL(path.join(HERE, "core.mjs")).href);
  process.argv = savedArgv;

  const { createRequire } = await import("node:module");
  const sdkRequire = createRequire(path.resolve(cfg.sdkPath));
  globalThis.WebSocket = sdkRequire("websocket").w3cwebsocket;
  const sdk = sdkRequire(path.resolve(cfg.sdkPath));
  const { schnorr } = sdkRequire("@noble/curves/secp256k1.js");
  sdk.initConsolePanicHook?.();

  fs.mkdirSync(path.resolve(cfg.dataDir), { recursive: true, mode: 0o700 });
  const fundingPrivateKeyHex = H.loadFundingPrivateKey(cfg.fundingWallet);
  const fundingPrivateKey = new sdk.PrivateKey(fundingPrivateKeyHex);
  const fundingAddress = fundingPrivateKey.toAddress(networkId).toString();

  const spendGuard = makeSpendGuard(cfg.limits ?? readLimits((k) => process.env[k]), fundingAddress);

  const rpc = await connectNode(sdk, networkId, cfg.rpcUrl, cfg.rpcFallback); // mainnet: resolve a PNN borsh node

  const spentOutpoints = new Set();
  const held = heldStore(cfg.dataDir, fundingAddress);
  const addressCodec = H.makeAddressCodec(sdk, networkId);
  const fundingProvider = H.makeFundingProvider({
    rpc, sdk, network: cfg.network, networkId,
    fundingPrivateKey, fundingPrivateKeyHex, fundingAddress, schnorr,
    spentOutpoints, checkSpend: spendGuard.check,
    preferredOutpoints: () => held.outpoints(), // a held payment's coins go first (held.mjs)
  });
  const signer = H.makeSigner({ schnorr, dataDir: cfg.dataDir });

  const wallet = {
    sdk, rpc, H, networkId, network: cfg.network, dataDir: cfg.dataDir, nodeUrl: rpc.nodeUrl,
    acceptPollMs: cfg.acceptPollMs > 0 ? cfg.acceptPollMs : 500,
    fundingAddress, addressCodec, fundingProvider, signer, spendGuard, spentOutpoints, held,
    // Non-hosted mainnet: the payer broadcasts + waits for acceptance, so the gateway settles via REST-verify.
    broadcast: cfg.network === "kaspa:mainnet" || process.env.KASPA_X402_PAYER_BROADCAST === "1", // also for a testnet gateway that verifies on chain
    chainApiBase: cfg.chainApiBase || CHAIN_API_BASE[cfg.network],
    async balanceSompi() {
      const utxos = await H.getAddressUtxos(rpc, fundingAddress);
      return utxos.reduce((s, u) => s + BigInt(u.amount), 0n);
    },
    async close() { await rpc.disconnect().catch(() => undefined); },
  };
  // A payment a gateway held and did not take, still open after 15 minutes while kx402 was not running:
  // its coins go back to the wallet now (held.mjs). A problem here is reported and does not stop the wallet.
  if (held.list().length && !cfg.skipHeldUpkeep)
    await withHeldUpkeep(wallet).catch((e) => console.error(`kx402: held payments: ${e instanceof Error ? e.message : e}`));
  return wallet;
}

// The held payments' upkeep under the wallet's lock (a self-send spends coins like a payment).
export async function withHeldUpkeep(wallet, opts = {}) {
  const lock = await acquireWalletLock(wallet.fundingAddress, { who: "kx402 held upkeep" });
  try {
    return await maintainHeld(wallet, { log: (l) => console.error(`kx402: ${l}`), ...opts });
  } finally { lock.release(); }
}

// The offer at `url`: its PAYMENT-REQUIRED header, and whether the gateway takes the payment after the report.
export async function fetchOffer(url) {
  const response = await fetch(url, { redirect: "error" });
  if (response.status !== 402) throw new Error(`${url} expected 402, got ${response.status}: ${await response.text()}`);
  const header = response.headers.get(PAYMENT_REQUIRED_HEADER);
  if (!header) throw new Error(`${url} missing PAYMENT-REQUIRED`);
  return { header, payAfter: response.headers.get(PAY_AFTER_HEADER) === "1" && process.env.KASPA_X402_PAY_AFTER !== "off" };
}

// Decode the base64-JSON PAYMENT-REQUIRED header and pick the exact requirement for our network.
export function readOffer(header, network) {
  let decoded;
  try { decoded = JSON.parse(Buffer.from(header, "base64").toString("utf8")); }
  catch { throw new Error("could not decode PAYMENT-REQUIRED header"); }
  const accepts = decoded.accepts || [];
  const req = accepts.find((a) => a.scheme === "exact" && a.network === network)
    || accepts.find((a) => a.scheme === "exact");
  if (!req) throw new Error(`offer has no exact requirement (schemes: ${accepts.map((a) => a.scheme).join(", ") || "none"})`);
  return {
    x402Version: decoded.x402Version,
    resource: decoded.resource,
    scheme: req.scheme,
    network: req.network,
    amount: String(req.amount),
    payTo: req.payTo,
    profile: req.extra?.profile || "standard-native",
    binding: req.extra?.binding || null,
    raw: header,
    requirement: req,
  };
}

// Pay an x402 exact offer at `url`. opts: { maxAmountSompi?, dry? }. Returns { offer, status, body, settlement? }.
// With `dry`, returns what the payment would be: the signed transaction (`safe`), or, when a budget is set, only
// its details and nothing signed, since a signed transaction could be broadcast without being counted.
export async function payExact(wallet, url, { maxAmountSompi, dry } = {}) {
  url = resourceUrl(url); // the same URL for the offer, the payment and the paid request
  // How long each step took, in ms, for callers that want to know where a payment's time goes.
  const timings = {};
  let mark = performance.now();
  const lap = (name) => { const t = performance.now(); timings[name] = Math.round(t - mark); mark = t; };
  const { header, payAfter: offered } = await fetchOffer(url);
  const payAfter = offered && !dry;
  lap("offer");
  const offer = readOffer(header, wallet.network);
  const maxSompi = String(wallet.spendGuard.maxFor(offer.amount, maxAmountSompi));

  const unsigned = Boolean(dry) && wallet.spendGuard.hasBudget;
  const client = new DirectModeClient({
    fundingProvider: unsigned
      ? { ...wallet.fundingProvider, payExactTransaction: (request) => wallet.fundingProvider.payExactTransaction(request, { sign: false }) }
      : wallet.fundingProvider,
    signer: wallet.signer,
    store: new MemoryChannelStore(),
    addressCodec: wallet.addressCodec,
    refundAddress: wallet.fundingAddress,
    supportedNetworks: [wallet.network],
    allowMainnet: wallet.network === "kaspa:mainnet",
    fetch: (input, init = {}) => fetch(input, { method: init.method, body: init.body, headers: init.headers, redirect: "error" }),
    maxPaymentRetries: 0,
    // Safety boundary derived from the offer itself: only pay this recipient/profile, up to our max.
    fundingPolicy: {
      allowedOrigins: [new URL(url).origin],
      allowedExactProfiles: [offer.profile],
      allowedPayTo: [offer.payTo],
      maximumExactAmountSompi: maxSompi,
    },
  });

  // From here the wallet's coins are read and one is spent: no other spender of this wallet may run until the
  // payment is accepted and its change coin exists (lock.mjs). A dry run spends nothing and takes no lock.
  const lock = dry ? null : await acquireWalletLock(wallet.fundingAddress, { who: "kx402 pay" });
  lap("lock");
  try {
  const paymentIdentifier = `kx402-${Date.now().toString(36)}-${Math.floor(performance.now()).toString(36)}`;
  const payment = await client.createPayment(header, { url, paymentIdentifier });
  if (payment.scheme !== "exact" || payment.paymentPayload.payload.type !== "exact-transaction")
    throw new Error("offer did not produce an exact-transaction payment");

  lap("build");
  // The wallet coins this payment spends and the change coins it creates, for callers that track coins.
  const safe = JSON.parse(payment.paymentPayload.payload.transaction);
  const fundingScript = wallet.sdk.payToAddressScript(wallet.fundingAddress);
  const { spent, change } = fundingReport(safe, Number(fundingScript.version ?? 0).toString(16).padStart(4, "0") + String(fundingScript.script));

  // What the wallet loses: the coins spent less the change, so the amount plus the network fee.
  const sum = (coins) => coins.reduce((s, c) => s + BigInt(c.amount), 0n);
  const costSompi = sum(spent) - sum(change);

  if (unsigned)
    return { offer, dry: true, signed: false, amount: offer.amount, fee: String(costSompi - BigInt(offer.amount)), payTo: offer.payTo, spent, change };

  if (dry) { // build only — return the safe-json tx without broadcasting or presenting (no spend)
    const tx = wallet.sdk.Transaction.deserializeFromSafeJSON(payment.paymentPayload.payload.transaction);
    return { offer, dry: true, txid: String(tx.id), spent, change, safe };
  }

  // Count the payment before anything leaves this process, and keep it counted whatever happens next
  // (it comes back only on the chain's proof that it can never go through: held.mjs).
  let spentAt;
  try {
    spentAt = wallet.spendGuard.record({ costSompi, amountSompi: offer.amount, txid: safe.id, payTo: offer.payTo });
  } catch (e) { // nothing was sent: the coins picked are free for another payment
    for (const c of spent) wallet.spentOutpoints.delete(outpointKey({ txid: c.txid, index: c.index }));
    throw e;
  }

  if (payAfter)
    return await presentHeld(wallet, { url, client, payment, safe, offer, spent, change, costSompi, spentAt, timings, lap });

  // Non-hosted mainnet: broadcast the signed tx ourselves and wait for on-chain acceptance, so the
  // gateway settles by observing it on-chain (the gateway never needs to broadcast → no gateway wRPC).
  let broadcastTxid = null;
  if (wallet.broadcast) {
    const tx = wallet.sdk.Transaction.deserializeFromSafeJSON(payment.paymentPayload.payload.transaction);
    const txid = String(tx.id);
    broadcastTxid = txid;
    await wallet.rpc.submitTransaction({ transaction: tx });
    lap("submit");
    await waitForAcceptance(wallet.chainApiBase, txid, safe, { pollMs: wallet.acceptPollMs });
    lap("accepted");
    lock?.release(); // accepted: the change coin is there for the next spender
    if (process.env.KX402_DIAG) await diagCompare(wallet.chainApiBase, txid, JSON.parse(payment.paymentPayload.payload.transaction));
  }

  // Submit the PAYMENT-SIGNATURE and return the response as-is (don't throw on non-200; the caller reports it).
  const sigHeader = encodePaymentSignatureHeader(payment.paymentPayload);
  const res = await fetch(url, { method: "GET", redirect: "error", headers: { [PAYMENT_SIGNATURE_HEADER]: sigHeader } });
  const text = await res.text();
  lap("paidRequest");
  let body; try { body = JSON.parse(text); } catch { body = text; }

  const result = { offer, status: res.status, body, txid: broadcastTxid, spent, change, timings };
  const settleHeader = res.headers.get(PAYMENT_RESPONSE_HEADER);
  if (res.status >= 200 && res.status < 300 && settleHeader) {
    const settlement = decodePaymentResponseHeader(settleHeader);
    const applied = await client.applySettlement(payment, settlement);
    const extra = readKaspaSettlementExtension(settlement);
    result.settlement = {
      transaction: settlement.transaction,
      amount: settlement.amount,
      chargedAmount: applied.chargedAmount,
      finality: extra?.finality,
      paymentOutputIndex: extra?.paymentOutputIndex,
    };
  }
  return result;
  } finally { lock?.release(); }
}

// Pay after the report: the payment goes to the gateway unbroadcast, and the gateway broadcasts it only once
// its report exists. The gateway's `charged` field says what happened; whenever the coins may still be the
// wallet's, they are recorded as held (held.mjs), so the next payment spends them first.
const PAY_AFTER_WAITS = { inUseMs: 5_000, collectMs: 20_000, collectTries: 3, unknownPollMs: 5_000, unknownForMs: 120_000, acceptForMs: 60_000 };

async function presentHeld(wallet, { url, client, payment, safe, offer, spent, change, costSompi, spentAt, timings, lap }) {
  const waits = { ...PAY_AFTER_WAITS, ...(wallet.payAfterWaits ?? {}) };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const sigHeader = encodePaymentSignatureHeader(payment.paymentPayload);
  const present = async () => {
    try {
      const res = await fetch(url, { method: "GET", redirect: "error", headers: { [PAYMENT_SIGNATURE_HEADER]: sigHeader } });
      const text = await res.text();
      let body; try { body = JSON.parse(text); } catch { body = text; }
      return { res, body };
    } catch (error) {
      return { error };
    }
  };
  const served = (g) => g.res && g.res.status >= 200 && g.res.status < 300 && g.body?.result !== undefined;
  const accepted = async () => {
    try {
      const r = await fetch(`${wallet.chainApiBase.replace(/\/+$/, "")}/transactions/${safe.id}?inputs=false&outputs=false`, { signal: AbortSignal.timeout(8000) });
      return r.ok && (await r.json()).is_accepted === true;
    } catch { return false; }
  };

  // Written down before the payment leaves this process: if kx402 stops while waiting for the gateway, the next
  // start finds the payment held and deals with it. Removed once the report is served.
  const entry = {
    txid: safe.id,
    outpoints: spent.map((c) => outpointKey({ txid: c.txid, index: c.index })),
    payer: wallet.fundingAddress,
    url,
    at: new Date().toISOString(),
    costSompi: String(costSompi),
    spentAt,
    charged: "presenting",
  };
  wallet.held.add(entry);

  let got = await present();
  lap("paidRequest");
  if (got.res?.status === 409 && got.body?.error === "payment_in_use") { await sleep(waits.inUseMs); got = await present(); }
  // taken but not handed over: the same payment collects the report
  for (let i = 0; i < waits.collectTries && !served(got) && got.body?.charged === true; i += 1) { await sleep(waits.collectMs); got = await present(); }
  // not known (no answer, or the gateway could not tell): the chain decides; accepted → collect
  if (!served(got) && (got.error || got.body?.charged === "unknown" || got.body?.charged === undefined)) {
    for (let waited = 0; waited < waits.unknownForMs; waited += waits.unknownPollMs) {
      if (await accepted()) {
        for (let i = 0; i < waits.collectTries && !served(got); i += 1) { got = await present(); if (!served(got)) await sleep(waits.collectMs); }
        break;
      }
      await sleep(waits.unknownPollMs);
    }
  }

  const result = { offer, payAfter: true, status: got.res?.status ?? 0, body: got.error ? { error: String(got.error?.message ?? got.error) } : got.body, txid: safe.id, spent, change, timings };
  if (served(got)) {
    const settleHeader = got.res.headers.get(PAYMENT_RESPONSE_HEADER);
    if (settleHeader) {
      const settlement = decodePaymentResponseHeader(settleHeader);
      const applied = await client.applySettlement(payment, settlement);
      const extra = readKaspaSettlementExtension(settlement);
      result.settlement = { transaction: settlement.transaction, amount: settlement.amount, chargedAmount: applied.chargedAmount, finality: extra?.finality, paymentOutputIndex: extra?.paymentOutputIndex };
    }
    wallet.held.remove(safe.id);
    // the gateway broadcast it and waited for acceptance; the change coin is there once the chain shows it
    await waitForAcceptance(wallet.chainApiBase, safe.id, safe, { pollMs: wallet.acceptPollMs, timeoutMs: waits.acceptForMs }).catch(() => undefined);
    return result;
  }
  // Not served: the signed payment exists and may still go through. Its coins are held; the next payment spends
  // them first, or they go back to the wallet after 15 minutes. Its cost stays counted until the chain shows it
  // can never go through.
  wallet.held.add({ ...entry, charged: got.body?.charged ?? "unknown" });
  for (const c of spent) wallet.spentOutpoints.delete(outpointKey({ txid: c.txid, index: c.index }));
  result.held = true;
  return result;
}

// The resource's input rides in the query on an exact GET: text for summarize, prompt/model for chat, etc.
export function applyInput(url, params = {}) {
  const u = new URL(resourceUrl(url));
  for (const key of ["text", "prompt", "model", "input"]) {
    if (params[key] !== undefined && params[key] !== null && params[key] !== true) u.searchParams.set(key, String(params[key]));
  }
  return resourceUrl(u.toString());
}
