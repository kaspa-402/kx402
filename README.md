# kx402 — Kaspa x402 agent payer

An agent-centric payer for [x402](https://x402.org) services settled on **Kaspa L1**. One package, three surfaces over the same proven payment core:

- **SDK** — `import { openWallet, payExact } from "kx402"` to pay x402 offers from your own code.
- **CLI** — `kx402 offer|pay|balance|addr` for humans and scripts.
- **MCP server** — drop `kx402-mcp` into an agent (Claude, etc.) so it can pay Kaspa x402 services as a tool.

It speaks the **x402 v2 exact / `standard-native`** flow against the [`@kaspa-x402`](https://github.com/elldeeone/kaspa-x402) binding — conforming to the standard wire format, not extending it. It's the demand side of the [Kaspa·402 marketplace](https://kaspa-402.org).

> ⚠️ Alpha, and `pay` spends real funds. Use testnet-10 first. Keep funding keys in `0600` files, never in git.

## What it solves

The internet's payment plumbing assumes a *person* is buying: you sign up, get an API key, put a card on file, click "approve." An AI agent can't do any of that — and you don't want to hand it your credit card. So agents can reason and act, but the moment a task needs a paid tool (data, compute, a model, an API), a human has to set up the billing first.

kx402 closes that gap. It gives an agent a wallet it can actually operate, and lets it pay per use on its own:

- **No account, no API key, no signup.** The agent pays the exact price for each call on the spot; it needs no relationship with the service.
- **Micropayments cards can't do.** Credit cards have a ~30¢ floor. Settling in KAS on Kaspa makes fractions-of-a-cent, per-call payments practical.
- **A wallet built for software, not fingers.** It builds, signs, sends, and proves a payment programmatically in about a second, with no human in the loop.
- **Guardrails so it can't run wild.** Every payment is capped at the offer's own price, paid only to that service, up to a limit you set — autonomy without the risk of overspending or paying the wrong party.

Think of it as a **prepaid card with strict rules baked in**: the agent can buy the specific things it needs, in tiny amounts, whenever it needs them, but it physically can't overspend or pay a stranger.

## Install

```bash
npm install -g kx402      # or: npm install kx402  (for SDK use)
npm run fetch-sdk         # downloads the rusty-kaspa v2.0.0 WASM SDK into ./vendor
```

Kaspa signing needs the official rusty-kaspa **v2.0.0** nodejs WASM SDK — npm's `kaspa-wasm` is a different/stale ABI and fails with *"memory access out of bounds"*. `npm run fetch-sdk` grabs the right one; then point `KASPA_X402_KASPA_WASM_MODULE` at the printed `kaspa.js` path.

## Configure

Copy `.env.example` to `.env` and fill it in (or pass any of these as flags / env vars):

| Variable | Meaning |
| --- | --- |
| `KASPA_X402_KASPA_WASM_MODULE` | Path to the v2.0.0 nodejs WASM SDK `kaspa.js` |
| `KASPA_X402_FUNDING_WALLET` | `wallet-key:/path/to/wallet.key` or a raw 64-hex key |
| `KASPA_X402_NETWORK` | `kaspa:mainnet` or `kaspa:testnet-10` (default) |
| `KASPA_X402_RPC_URL` | Optional: your own node's wRPC address (it must be synced and run with `--utxoindex`). Unset: a public PNN node is resolved automatically |
| `KASPA_X402_RPC_FALLBACK` | Optional: `resolver` lets kx402 use a public node when the configured one does not answer. Unset: the configured node or nothing |
| `KASPA_X402_ACCEPT_POLL_MS` | Optional: how often the chain index is asked whether a payment is accepted (default 500) |
| `KASPA_X402_LOCK_DIR` | Optional: where the wallet lock is kept (default `~/.kx402/locks`) |
| `KASPA_X402_MAX_PER_PAYMENT_SOMPI` | Optional; see [Spending limits](#spending-limits) |
| `KASPA_X402_BUDGET_SOMPI`, `KASPA_X402_BUDGET_PERIOD` | Optional; see [Spending limits](#spending-limits) |

## Spending limits

`max_sompi` (and `--max`) is chosen by the caller, so an agent sets its own. Whoever runs the wallet can add limits the agent does not choose:

| Variable | Meaning |
| --- | --- |
| `KASPA_X402_MAX_PER_PAYMENT_SOMPI` | Hard cap on the amount of one payment. `max_sompi` / `--max` can only lower it. |
| `KASPA_X402_BUDGET_SOMPI` | Most the wallet may spend per period, network fees included. |
| `KASPA_X402_BUDGET_PERIOD` | The period, such as `30m`, `24h` or `7d`. It rolls: each payment counts for one full period. Set together with the budget. |

They apply to the MCP server, `kx402 pay`, `kx402 serve` and the SDK alike, and have no command-line flag. Unset, nothing changes. A value that cannot be read is an error, not "no limit".

The budget is counted from a log of payments, one file per wallet address, in `KASPA_X402_DATA_DIR` (an absolute path) or `~/.kx402`. Each payment is checked before it is signed and written to the log before it is sent. It then stays counted even if it fails or its outcome is unknown, because it may have gone through; it comes back only when the chain shows it can never go through (see Pay after the report). If the log cannot be read, written or understood, kx402 refuses to pay. The log is never trimmed; deleting it starts the count again.

With a budget set, `--dry` (and `dry` in the SDK) shows the amount, the fee, the recipient, the coins it would spend and the change, but signs nothing: a signed transaction could be broadcast by anyone who has it, without being counted. A dry run is held to the limits and is not counted.

**What this does not do.** It stops an agent that goes wrong: one that loops, or is talked into paying. It does not stop someone who has the funding key, or who can change the variables or the log, since all of them are on the same machine. An agent with a shell under the same user is in that position. Keep in the wallet only what you can afford to lose.

## Pay after the report

A gateway that answers its offer with `x-pay-after-report: 1` takes the payment only once its report exists.
kx402 then sends the payment signed but not broadcast, and the gateway broadcasts it when it hands the report
over. This is on whenever a gateway offers it; `KASPA_X402_PAY_AFTER=off` keeps the usual flow (broadcast
first) everywhere.

- **Served:** the report comes back with the payment taken.
- **Not served:** the gateway's `charged` field says what happened. "Unknown" is settled from the chain, and a
  payment taken but not handed over is presented again to collect the report.
- **Held coins:** a payment that was not served still exists, signed, and could go through later whoever holds
  it. Its coins are kept in `held-<address>.json` in the data directory. The next payment spends them first; if
  none comes within 15 minutes, they are sent back to the wallet (at the next start if kx402 was not running).
  Either way the old payment can then never go through. `kx402 held` lists them; `kx402 release-held` sends
  them back now.
- **Budget:** the cost of a payment that was not served stays counted until the chain shows one of its coins
  spent by another transaction. A gateway saying "not charged" is never enough on its own.

## CLI

```bash
kx402 addr    --config-file .env                 # show the wallet address (fund it first)
kx402 balance --config-file .env                 # spendable KAS
kx402 offer  https://host/exact --config-file .env   # inspect a 402 offer (no payment)
kx402 pay    https://host/exact --prompt "hi" --config-file .env   # pay and print the result
kx402 serve  --config-file .env                  # stay open; pay requests given as JSON lines on stdin
kx402 held   --config-file .env                  # payments a gateway held and did not take, and what the chain shows
kx402 release-held --config-file .env            # send their coins back to the wallet now
```

Input rides in the query on an exact GET — use `--text` / `--prompt` / `--model` / `--input` as the resource expects. Safety flags: `--max <sompi>` caps the spend; `--dry` builds the signed tx without broadcasting (with a [budget](#spending-limits) set, it shows the payment's details and signs nothing).

A payment is funded from one coin (UTXO) when one covers it, otherwise from several, largest first, up to 50. The fee is 0.02 KAS; from 14 coins up it rises with the transaction's mass (about 0.068 KAS at 50 coins), and a payment whose fee would be under the network minimum is not built. With `--json` (and `--dry`) the result lists the coins the payment spent and the change coins it created: `spent` and `change`, each a list of `{ txid, index, amount }` in sompi, and `timings`: how long each step took, in ms (`offer`, `lock`, `build`, `submit`, `accepted`, `paidRequest`).

**One spender at a time.** A payment holds a lock on its wallet from before it reads the wallet's coins until the payment is accepted, so two payments from one wallet (two `kx402 pay`, a `serve` and a `pay`, or another program that takes the same lock) wait for each other instead of spending the same coin. The lock is a file, `wallet-<first 16 hex of sha256(address)>.lock` in `KASPA_X402_LOCK_DIR`, created exclusively and holding `{"pid","who","since"}`; one left by a process that is gone is taken over. A waiter gives up after two minutes and names the holder.

**Paying often: `kx402 serve`.** Starting kx402 loads the SDK, finds a node and connects before it can pay. `serve` does that once and keeps the wallet and the connection open. It writes `{"ready":true,"address","node"}`, then answers each line `{"id","url","max"}` with `{"id","ok":true,"result":{…}}` (what `pay --json` prints) or `{"id","ok":false,"error":"…"}`, one payment at a time. The node is checked before each payment and replaced when it has stopped answering. Closing stdin ends it.

**Waiting for acceptance.** After sending a payment kx402 waits until the public chain index reports it accepted with its inputs and outputs, because that index is what a gateway checks the payment against; presenting earlier gets a payment that is on the chain refused. The index shows a payment a few seconds after it was sent.

## SDK

```js
import { openWallet, payExact, resolveWalletConfig } from "kx402";

const wallet = await openWallet(resolveWalletConfig());   // reads env / .env
const r = await payExact(wallet, "https://host/exact?prompt=hello");
console.log(r.status, r.body, r.settlement);
await wallet.close();
```

Every payment is bounded by a `fundingPolicy` derived from the offer itself — it will only pay the offer's `payTo`, at its `profile`, up to your max.

## MCP server

Run `kx402 mcp` (or the `kx402-mcp` bin) — a stdio server exposing `kaspa_x402_address`, `kaspa_x402_balance`, `kaspa_x402_offer`, and `kaspa_x402_pay` (which spends real funds, bounded by `max_sompi` and by your [spending limits](#spending-limits)). Example client config:

```json
{
  "mcpServers": {
    "kx402": {
      "command": "npx",
      "args": ["-y", "kx402", "mcp"],
      "env": {
        "KASPA_X402_KASPA_WASM_MODULE": "/abs/path/vendor/kaspa-wasm32-sdk/nodejs/kaspa/kaspa.js",
        "KASPA_X402_FUNDING_WALLET": "wallet-key:/abs/path/wallet.key",
        "KASPA_X402_NETWORK": "kaspa:testnet-10"
      }
    }
  }
}
```

## How it settles

On mainnet, kx402 uses **non-hosted settlement**: it broadcasts the signed tx itself, waits for acceptance on the same REST indexer the gateway verifies against, then presents the `PAYMENT-SIGNATURE` — so the gateway settles by *observing* the accepted tx and never needs to broadcast. All within the standard x402 v2 lifecycle.

## Related

- [`@kaspa-x402`](https://github.com/elldeeone/kaspa-x402) — the Kaspa x402 binding this builds on.
- [kaspa-402.org](https://kaspa-402.org) — the marketplace of x402-payable services on Kaspa.

## License

MIT
