// The URL a payment is made for, written the way the gateway will see it. A payment is bound to its
// request, and it is on chain before the gateway answers, so the URL must be the same at both ends.
// Two things differ on the way: a "?" with nothing after it (some servers drop it, and the payment
// is then for a request the gateway never saw) and a "#fragment" (never sent at all). Both are
// removed here, before the offer is fetched and before anything is signed.
export function resourceUrl(url) {
  const u = new URL(url);
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error(`not an http(s) URL: ${url}`);
  u.hash = "";
  if (u.search === "") u.search = ""; // drops a bare "?"
  return u.toString();
}
