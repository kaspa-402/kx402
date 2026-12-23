// Presenting a payment, and presenting it again. A gateway that took a payment and then could not
// deliver answers 502 with `retryable: true`: the same payment, presented again for the same
// request, is served without being charged twice. Pure: the fetch and the sleep are passed in.

export const DEFAULT_RETRY_DELAYS_MS = [5_000, 20_000];

// Present `header` at `url`; on a retryable failure present it again after each delay.
// → { status, body, headers, retries } of the last answer.
export async function presentWithRetry({ fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), url, headerName, header, delays = DEFAULT_RETRY_DELAYS_MS }) {
  let retries = 0;
  for (;;) {
    const res = await fetchImpl(url, { method: "GET", redirect: "error", headers: { [headerName]: header } });
    const text = await res.text();
    let body; try { body = JSON.parse(text); } catch { body = text; }
    const retryable = res.status === 502 && body && typeof body === "object" && body.retryable === true;
    if (!retryable || retries >= delays.length) return { status: res.status, body, headers: res.headers, retries };
    await sleep(delays[retries]);
    retries += 1;
  }
}

// What a caller needs to present the payment again later, when the gateway said it may.
export function retryTicket(url, header, body) {
  return body && typeof body === "object" && body.retryable === true
    ? { url, payment: header, until: body.retryUntil ?? null }
    : null;
}
