// Choosing the coins (UTXOs) that fund a payment. Pure functions, no SDK and no network.

// The most coins one payment may spend. Each signed input costs about 1,120 grams of transaction
// mass and a standard transaction may weigh 100,000, so 50 leaves a wide margin.
export const MAX_FUNDING_INPUTS = 50;

export function outpointKey(outpoint) {
  return `${outpoint.txid.toLowerCase()}:${outpoint.index}`;
}

// Pick coins worth at least `minimumAmount` sompi from `candidates` ({ outpoint, amount }[]), never
// one in `spentOutpoints`. One coin when a single coin covers the amount (the largest, as before);
// otherwise the largest coins first until they cover it, so the payment uses as few as possible.
// Throws when the usable coins, or the first `maxInputs` of them, do not reach the amount.
export function selectFundingUtxos(candidates, minimumAmount, spentOutpoints, maxInputs = MAX_FUNDING_INPUTS) {
  const usable = candidates
    .filter((utxo) => !spentOutpoints?.has(outpointKey(utxo.outpoint)))
    .sort((left, right) => {
      const l = BigInt(left.amount), r = BigInt(right.amount);
      return l > r ? -1 : l < r ? 1 : 0;
    });
  const selected = [];
  let total = 0n;
  for (const utxo of usable) {
    if (selected.length >= maxInputs) break;
    selected.push(utxo);
    total += BigInt(utxo.amount);
    if (total >= minimumAmount) return selected;
  }
  const all = usable.reduce((sum, utxo) => sum + BigInt(utxo.amount), 0n);
  if (all >= minimumAmount)
    throw new Error(
      `funding ${minimumAmount} sompi would take more than ${maxInputs} coins (the ${maxInputs} largest hold ${total} of ${all} sompi in ${usable.length}); consolidate the wallet`,
    );
  throw new Error(
    `wallet cannot fund ${minimumAmount} sompi: ${all} sompi usable in ${usable.length} coin(s)`,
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
