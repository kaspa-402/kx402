// Choosing the coins (UTXOs) that fund a payment. Pure functions, no SDK and no network.

// The most coins one payment may spend. Each signed input costs about 1,120 grams of transaction
// mass and a standard transaction may weigh 100,000, so 50 leaves a wide margin.
export const MAX_FUNDING_INPUTS = 50;

// The fee a payment spending `inputCount` coins pays, in sompi: `baseFee`, or more when the
// transaction is heavy enough that the network's minimum (100 sompi per gram of mass) would pass
// it. The mass is estimated high (1,500 grams, plus 1,200 per coin) and 10 % is added.
export function feeForInputs(inputCount, baseFee) {
  const byMass = 110n * (1_500n + 1_200n * BigInt(inputCount));
  return byMass > baseFee ? byMass : baseFee;
}

export function outpointKey(outpoint) {
  return `${outpoint.txid.toLowerCase()}:${outpoint.index}`;
}

// Pick coins worth at least `minimumAmount` sompi from `candidates` ({ outpoint, amount }[]), never
// one in `spentOutpoints`. `minimumAmount` is a bigint, or a function of the number of coins picked
// (more coins, more fee). One coin when a single coin covers the amount (the largest, as before);
// otherwise the largest coins first until they cover it, so the payment uses as few as possible.
// Throws when the usable coins, or the first `maxInputs` of them, do not reach the amount.
// `preferred` (outpoint keys) come first whatever their size: the coins of a payment a gateway holds
// signed but did not take (held.mjs), so the next payment spends them and the old one can never go through.
export function selectFundingUtxos(candidates, minimumAmount, spentOutpoints, maxInputs = MAX_FUNDING_INPUTS, preferred = new Set()) {
  const minimumFor = typeof minimumAmount === "function" ? minimumAmount : () => minimumAmount;
  const first = (utxo) => (preferred.has(outpointKey(utxo.outpoint)) ? 0 : 1);
  const usable = candidates
    .filter((utxo) => !spentOutpoints?.has(outpointKey(utxo.outpoint)))
    .sort((left, right) => {
      if (first(left) !== first(right)) return first(left) - first(right);
      const l = BigInt(left.amount), r = BigInt(right.amount);
      return l > r ? -1 : l < r ? 1 : 0;
    });
  const selected = [];
  let total = 0n;
  for (const utxo of usable) {
    if (selected.length >= maxInputs) break;
    selected.push(utxo);
    total += BigInt(utxo.amount);
    if (total >= minimumFor(selected.length)) return selected;
  }
  const all = usable.reduce((sum, utxo) => sum + BigInt(utxo.amount), 0n);
  const wanted = minimumFor(Math.max(1, selected.length));
  if (selected.length >= maxInputs && usable.length > maxInputs)
    throw new Error(
      `funding ${wanted} sompi would take more than ${maxInputs} coins (the ${maxInputs} largest hold ${total} of ${all} sompi in ${usable.length}); consolidate the wallet`,
    );
  throw new Error(
    `wallet cannot fund ${wanted} sompi: ${all} sompi usable in ${usable.length} coin(s)`,
  );
}

// What a built payment does to the wallet's coins, read from its safe-JSON transaction: the coins
// it spends and the change coins it creates. `fundingScriptPublicKey` is the wallet's script in the
// transaction's own serialization (version, then script, in hex). Output `paymentOutputIndex` is the
// payment itself and never counts as change.
export function fundingReport(safeTx, fundingScriptPublicKey, paymentOutputIndex = 0) {
  const spent = safeTx.inputs
    .filter((input) => input.utxo?.scriptPublicKey === fundingScriptPublicKey)
    .map((input) => ({ txid: input.transactionId, index: input.index, amount: String(input.utxo.amount) }));
  const change = safeTx.outputs
    .map((output, index) => ({ output, index }))
    .filter(({ output, index }) => index !== paymentOutputIndex && output.scriptPublicKey === fundingScriptPublicKey)
    .map(({ output, index }) => ({ txid: safeTx.id, index, amount: String(output.value) }));
  return { spent, change };
}
